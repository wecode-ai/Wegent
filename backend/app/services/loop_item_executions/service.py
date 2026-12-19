# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Wework project task execution records.

The queue is a derived view over `loop_item_executions`: any row in a
non-terminal state is part of the queue. This service owns the run lifecycle
(assignment -> approval -> queued -> claimed -> running -> terminal) plus
lease-based recovery. Executors own local capacity and pull work when a slot is
available; Backend stores observable state and atomically prevents duplicate
claims across devices.
"""

import json
import logging
from collections.abc import Collection
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from urllib.parse import urlsplit

from fastapi import HTTPException, status
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session, load_only
from sqlalchemy.orm.attributes import set_committed_value

from app.models.delivery import (
    CloudProject,
    CloudProjectLocalBinding,
    LoopItem,
    ProjectChatAgent,
    RuntimeProfile,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
)
from app.models.kind import Kind
from app.models.loop_item_execution import EPOCH_TIME, LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage, project_chat_message_key
from app.models.user import User
from app.schemas.plugin_config import validate_non_secret_plugin_configs
from app.schemas.project_chat import ProjectChatWorkspaceBindingView
from app.schemas.runtime_work import RuntimeTaskCreateRequest
from app.services.execution_permission_scope import execution_resource_scope
from app.services.loop_item_executions.cancellation import (
    REVOCATION_NOTE_PREFIX,
    PendingCancellation,
    authorization_revoked,
    execution_cancellation_target,
)
from app.services.loop_item_executions.notification import notify_execution_lifecycle
from app.services.loop_item_executions.profile import (
    WeworkExecutionProfile,
    WeworkExecutionProfileError,
    validate_wework_execution_target,
)
from app.services.loop_item_executions.runtime_identity import (
    bind_comment_user_identity,
    execution_actor_options,
    execution_conversation_task_id,
    execution_runtime_task_id,
    execution_runtime_turn_id,
    runtime_task_id_for,
)
from app.services.loop_items.locking import (
    lock_execution_for_update,
    lock_existing_issue,
    lock_issue_executions,
)
from app.services.project_automation_domain import (
    TERMINAL_RUN_STATUSES,
    status_automation_target,
)
from app.services.project_runner_grants import (
    checked_offers,
    project_model_options,
    resolve_execution_device,
    resolved_environment,
)
from app.services.workspaces.storage import workspace_id_for_project

logger = logging.getLogger(__name__)


def _safe_model_endpoint(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        return ""
    parsed = urlsplit(value.strip())
    if not parsed.scheme or not parsed.hostname:
        return "<invalid-url>"
    port = f":{parsed.port}" if parsed.port is not None else ""
    return f"{parsed.scheme}://{parsed.hostname}{port}{parsed.path}"


@dataclass
class TaskContext:
    """Minimal live task data needed to run one execution."""

    id: str
    cloud_project_id: str
    title: str
    description: str
    status: str | None
    priority: str | None
    parent_id: str | None = None
    tags: list[str] = field(default_factory=list)
    assignee_user_id: int | None = None
    assignee_agent_id: str | None = None
    assignee_team_id: int | None = None
    created_by_user_id: int | None = None

    def to_context(self) -> dict[str, Any]:
        return asdict(self)


class WeworkRuntimeConfigurationError(RuntimeError):
    """The execution intent cannot be materialized on its selected target."""


STATUS_PENDING_APPROVAL = "pending_approval"
STATUS_WAITING_RUNTIME = "waiting_runtime"
STATUS_QUEUED = "queued"
STATUS_CLAIMED = "claimed"
STATUS_RUNNING = "running"
STATUS_CANCEL_REQUESTED = "cancel_requested"
STATUS_COMPLETED = "completed"
STATUS_FAILED = "failed"
STATUS_CANCELLED = "cancelled"

TERMINAL_STATUSES = {STATUS_COMPLETED, STATUS_FAILED, STATUS_CANCELLED}
ACTIVE_STATUSES = {
    STATUS_WAITING_RUNTIME,
    STATUS_PENDING_APPROVAL,
    STATUS_QUEUED,
    STATUS_CLAIMED,
    STATUS_RUNNING,
    STATUS_CANCEL_REQUESTED,
}
CAPACITY_STATUSES = {STATUS_CLAIMED, STATUS_RUNNING, STATUS_CANCEL_REQUESTED}

OBSERVED_UNCONFIRMED = "unconfirmed"
OBSERVED_ACCEPTED = "accepted"
OBSERVED_RUNNING = "running"
OBSERVED_SUCCEEDED = "succeeded"
OBSERVED_FAILED = "failed"
OBSERVED_CANCELLED = "cancelled"

SYNC_PENDING = "pending"
SYNC_IN_SYNC = "in_sync"
SYNC_STALE = "stale"
SYNC_DIVERGED = "diverged"


def runtime_device_identity_ids(
    db: Session,
    runtime_device_id: str,
    *,
    owner_user_id: int | None = None,
) -> list[str]:
    """Resolve every identity of the device that reported a Runtime event.

    Record routes are already globally unambiguous. Legacy aliases are expanded
    only inside the authenticated owner's device namespace.
    """

    submitted = runtime_device_id.strip()
    if not submitted:
        return []
    if owner_user_id is None:
        return [submitted]
    from app.services.device.identity import (
        device_identity_ids,
        resolve_owned_device_alias,
    )

    device = resolve_owned_device_alias(
        db,
        user_id=owner_user_id,
        device_id=submitted,
    )
    if device is None:
        return [submitted]
    return list(dict.fromkeys([submitted, *device_identity_ids(device)]))


def _same_runtime_device(
    db: Session,
    *,
    owner_user_id: int,
    left_device_id: str,
    right_device_id: str,
) -> bool:
    """Return whether two authenticated Runtime identities name one device."""

    left_ids = set(
        runtime_device_identity_ids(
            db,
            left_device_id,
            owner_user_id=owner_user_id,
        )
    )
    right_ids = set(
        runtime_device_identity_ids(
            db,
            right_device_id,
            owner_user_id=owner_user_id,
        )
    )
    return bool(left_ids.intersection(right_ids))


def runtime_configuration_complete(
    *,
    execution_device_id: str | None,
    model: object,
    require_model: bool = True,
    workspace_binding_required: bool = False,
    workspace_binding: object = None,
) -> bool:
    """Return whether non-device Runtime configuration is complete.

    A project-authorized Runtime selects and binds the device when it claims
    the execution, so assignment does not require a pre-bound device.
    """

    del execution_device_id
    return bool(
        (not require_model or (isinstance(model, str) and bool(model.strip())))
        and (not workspace_binding_required or isinstance(workspace_binding, dict))
    )


def execution_scope_for(
    *,
    loop_item_id: str,
    agent_id: str,
    team_id: int | None = None,
    automation_run_id: str,
    assignment_id: str | None = None,
) -> str:
    """Return the concurrency and retry scope for one execution attempt."""

    if assignment_id and automation_run_id:
        return f"assignment:{automation_run_id}"
    if agent_id:
        return f"project_robot:{loop_item_id}"
    if team_id:
        return f"wegent_team:{loop_item_id}"
    automation_identity = automation_run_id or loop_item_id
    return f"automation:{automation_identity}"


PRIORITY_WEIGHTS = {
    "none": 0,
    "low": 10,
    "medium": 20,
    "high": 30,
    "urgent": 40,
}

DEFAULT_MAX_RETRIES = 1
DEFAULT_LEASE_SECONDS = 5 * 60
DEFAULT_STALL_TEXT_TIMEOUT_SECONDS = 20 * 60


def _optional_text(value: str) -> str | None:
    return value or None


def _optional_user_id(value: int) -> int | None:
    return value or None


def _optional_datetime(value: datetime) -> datetime | None:
    return None if loop_datetime_value_is_unset(value) else value


def priority_weight(priority: Optional[str]) -> int:
    """Map a task priority label to a queue order weight (higher jumps first)."""

    return PRIORITY_WEIGHTS.get(priority or "none", 0)


def execution_display_state(execution: LoopItemExecution) -> str:
    """Return the single user-facing state derived from execution truth."""

    if execution.status == STATUS_COMPLETED:
        return "succeeded"
    if execution.status in {STATUS_FAILED, STATUS_CANCELLED}:
        return execution.status
    if execution.sync_state in {SYNC_STALE, SYNC_DIVERGED}:
        return "unknown"
    if execution.status == STATUS_PENDING_APPROVAL:
        return "waiting_approval"
    if execution.status == STATUS_WAITING_RUNTIME:
        return "waiting_runtime"
    if execution.status == STATUS_QUEUED:
        return "queued"
    if execution.status == STATUS_CANCEL_REQUESTED:
        return "cancelling"
    if execution.status == STATUS_CLAIMED:
        return "starting"
    if (
        execution.status == STATUS_RUNNING
        and execution.observed_state == OBSERVED_RUNNING
    ):
        return "running"
    return "waiting_runtime"


def execution_human_waiting_since(execution: LoopItemExecution | None) -> str | None:
    """A finished attempt returns work to people; execution timestamps are UTC."""
    if execution is None or execution_display_state(execution) not in {
        "succeeded",
        "failed",
        "cancelled",
    }:
        return None
    completed_at = _optional_datetime(execution.completed_at)
    if not isinstance(completed_at, datetime):
        return None
    if completed_at.tzinfo is None:
        completed_at = completed_at.replace(tzinfo=timezone.utc)
    return completed_at.astimezone(timezone.utc).isoformat()


def execution_processing_actor(
    execution: LoopItemExecution | None, ai_state: object
) -> dict[str, str] | None:
    """Only an observed running execution identifies the current AI actor."""
    if execution is None or execution_display_state(execution) != "running":
        return None
    name = ai_state.get("agent_name") if isinstance(ai_state, dict) else None
    if not isinstance(name, str) or not name.strip():
        return None
    return {"kind": "agent", "name": name.strip()}


def execution_ai_state(
    db: Session,
    execution: LoopItemExecution,
    *,
    existing: object = None,
) -> dict[str, object] | None:
    """Project task AI metadata from the authoritative execution attempt.

    Message identifiers and prompts remain useful presentation context, but
    their cached status and Runtime address must never override the newest
    execution row.
    """

    if execution.status == STATUS_PENDING_APPROVAL:
        return None
    agent = db.get(ProjectChatAgent, execution.agent_id) if execution.agent_id else None
    team = db.get(Kind, execution.team_id) if execution.team_id else None
    return execution_ai_state_from_resources(
        execution, existing=existing, agent=agent, team=team
    )


def execution_ai_state_from_resources(
    execution: LoopItemExecution,
    *,
    existing: object = None,
    agent: ProjectChatAgent | None = None,
    team: Kind | None = None,
) -> dict[str, object] | None:
    """Render execution state using resources loaded by the caller."""
    if execution.status == STATUS_PENDING_APPROVAL:
        return None
    state = dict(existing) if isinstance(existing, dict) else {}

    def iso(value: datetime) -> str | None:
        optional = _optional_datetime(value)
        return optional.isoformat() if optional is not None else None

    state.update(
        {
            "run_id": state.get("run_id") or f"exec-{execution.id}",
            "status": execution_display_state(execution),
            "agent_id": execution.agent_id or None,
            "team_id": execution.team_id or None,
            "agent_name": (
                team.name
                if execution.executor_type == "wegent_team" and team is not None
                else ((agent.title or agent.name) if agent is not None else None)
            ),
            "runtime_device_id": execution.runtime_device_id or None,
            "runtime_task_id": execution.runtime_task_id or None,
            "started_at": iso(execution.started_at),
            "heartbeat_at": iso(execution.heartbeat_at),
            "lease_expires_at": iso(execution.lease_expires_at),
            "completed_at": iso(execution.completed_at),
            "updated_at": iso(execution.updated_at),
            "last_error": execution.error_message or None,
        }
    )
    return state


def _occupied_execution_scopes(
    db: Session,
    execution_scopes: set[str] | None = None,
) -> set[str]:
    """Return scopes whose previous attempt may still own a Runtime process."""

    if execution_scopes is not None and not execution_scopes:
        return set()
    query = db.query(LoopItemExecution.execution_scope).filter(
        LoopItemExecution.status.in_(CAPACITY_STATUSES),
        LoopItemExecution.execution_scope != "",
    )
    if execution_scopes is not None:
        query = query.filter(
            LoopItemExecution.execution_scope.in_(execution_scopes),
        )
    return {scope for (scope,) in query.all()}


def _canonical_execution_device(
    db: Session,
    *,
    owner_user_id: int,
    submitted_device_id: str,
) -> str:
    """Resolve a submitted device identity to the canonical logical id.

    The local App puller submits the desktop App registration id (for example
    ``electron-b93c95cf-...``), while queue rows persist the canonical logical
    device id (for example ``local-device``) at enqueue time. Claim matching
    must use the same canonical id the row was written with, otherwise the
    queued run can never be claimed. Unresolved identities are returned as-is
    so legacy rows keep their original matching semantics.
    """

    if not submitted_device_id:
        return submitted_device_id
    from app.services.device.runtime_route import normalize_execution_device_id

    return (
        normalize_execution_device_id(
            db,
            user_id=owner_user_id,
            submitted_device_id=submitted_device_id,
        )
        or submitted_device_id
    )


def _owned_execution_device_ids(
    db: Session,
    *,
    owner_user_id: int,
    submitted_device_id: str,
) -> list[str]:
    """Return every queue identity for one user-owned device."""

    from app.services.device.identity import (
        device_identity_ids,
        resolve_owned_device_alias,
    )

    device = resolve_owned_device_alias(
        db,
        user_id=owner_user_id,
        device_id=submitted_device_id,
    )
    return device_identity_ids(device) if device is not None else [submitted_device_id]


def _issue_runtime_device(
    db: Session,
    *,
    loop_item_id: str,
    exclude_execution_id: int,
) -> str:
    """Return the latest device that actually claimed this Issue."""

    previous = (
        db.query(LoopItemExecution)
        .filter(
            LoopItemExecution.loop_item_id == loop_item_id,
            LoopItemExecution.id != exclude_execution_id,
            LoopItemExecution.runtime_device_id != "",
        )
        .order_by(LoopItemExecution.id.desc())
        .first()
    )
    return str(previous.runtime_device_id or "") if previous is not None else ""


def _matches_issue_device_affinity(
    db: Session,
    *,
    execution: LoopItemExecution,
    owner_user_id: int,
    submitted_device_id: str,
) -> bool:
    """Keep every execution of one Issue on its latest claimed device."""

    from app.services.device.identity import resolve_owned_device_alias
    from app.services.runner_recovery import original_session, session_matches
    from app.services.runner_routing import issue_binding

    if original_session(execution):
        runner = resolve_owned_device_alias(
            db, user_id=owner_user_id, device_id=submitted_device_id
        )
        return runner is not None and session_matches(db, execution, runner.id)

    try:
        bound = issue_binding(db, execution.loop_item_id)
    except HTTPException:
        return False
    if bound:
        runner = resolve_owned_device_alias(
            db, user_id=owner_user_id, device_id=submitted_device_id
        )
        return runner is not None and str(runner.id) == bound
    affinity_device_id = _issue_runtime_device(
        db,
        loop_item_id=execution.loop_item_id,
        exclude_execution_id=execution.id,
    )
    return not affinity_device_id or _same_runtime_device(
        db,
        owner_user_id=owner_user_id,
        left_device_id=affinity_device_id,
        right_device_id=submitted_device_id,
    )


def _execution_is_claimable_by_device(
    db: Session,
    *,
    execution: LoopItemExecution,
    owner_user_id: int,
    submitted_device_id: str,
) -> bool:
    """Check current execution authority, resource grants, and Issue affinity."""

    from app.services.collaboration_revocation import execution_authorized
    from app.services.runner_routing import execution_device_authorized

    if execution.assignment_pending or execution.execution_environment == "wegent":
        return False

    runner = resolve_execution_device(
        db, execution, user_id=owner_user_id, device_id=submitted_device_id
    )
    if (
        not execution_authorized(db, execution)
        or runner is None
        or not execution_device_authorized(db, execution, runner)
    ):
        return False
    if execution.uses_runner_routing:
        from app.services.runner_routing import eligible_runner

        device_permitted = eligible_runner(db, execution, runner)
    else:
        device_permitted = _matches_issue_device_affinity(
            db,
            execution=execution,
            owner_user_id=owner_user_id,
            submitted_device_id=submitted_device_id,
        )
    if not device_permitted:
        return False
    from app.services.loop_item_executions.workday import permits_execution_start

    return permits_execution_start(db, execution, utcnow())


def _agent_limits(db: Session, agent_ids: set[str]) -> dict[str, int]:
    if not agent_ids:
        return {}
    from app.services.project_chat.service import bot_max_concurrent_executions

    return {
        row.id: bot_max_concurrent_executions(row)
        for row in db.query(ProjectChatAgent)
        .filter(ProjectChatAgent.id.in_(agent_ids))
        .all()
    }


def _next_claimable_candidate(
    rows: list[LoopItemExecution],
    *,
    occupied_scopes: set[str],
) -> LoopItemExecution | None:
    """Return the first priority/FIFO row whose execution scope is free."""

    return next(
        (
            row
            for row in rows
            if not row.execution_scope or row.execution_scope not in occupied_scopes
        ),
        None,
    )


def utcnow() -> datetime:
    """Naive UTC timestamp matching the loop_items convention."""

    return datetime.now(timezone.utc).replace(tzinfo=None)


def _agent_text_produced(db: Session, execution: LoopItemExecution) -> bool | None:
    """Report whether a run emitted assistant text, or None when unknowable.

    Device runs key their activity row by the Runtime task identity. Managed
    Wegent runs execute in the Chat runtime, never claim a device, and key the
    same row by loop item plus agent instead. A run carrying neither identity
    cannot be probed at all.
    """

    if execution.runtime_device_id and execution.runtime_task_id:
        identity = (
            ProjectChatMessage.runtime_device_id == execution.runtime_device_id,
            ProjectChatMessage.runtime_task_id
            == execution_conversation_task_id(execution),
        )
    elif execution.agent_id:
        identity = (
            ProjectChatMessage.task_id == execution.loop_item_id,
            ProjectChatMessage.agent_id == execution.agent_id,
        )
    else:
        return None
    query = db.query(ProjectChatMessage)
    trigger_id = execution.runtime_origin_context.get("comment_trigger_message_id")
    if trigger_id:
        query = query.filter(ProjectChatMessage.trigger_message_id == trigger_id)
    message = query.filter(
        *identity,
        ProjectChatMessage.sender_type == "agent",
        loop_datetime_is_unset(ProjectChatMessage.deleted_at),
        func.length(func.trim(ProjectChatMessage.content)) > 0,
    ).first()
    return message is not None


class LoopItemExecutionService:
    """Lifecycle, profile compilation, and claiming for Wework executions."""

    # ------------------------------------------------------------------
    # Creation and approval
    # ------------------------------------------------------------------

    def create_for_assignment(
        self,
        db: Session,
        *,
        loop_item_id: str,
        cloud_project_id: str,
        agent: ProjectChatAgent,
        assigner_user_id: int,
        environment: str,
        execution_device_id: Optional[str],
        priority: Optional[str],
        automation_context: dict[str, Any] | None = None,
        instruction: str | None = None,
        manager_intent: dict[str, Any] | None = None,
    ) -> LoopItemExecution:
        """Prepare and enqueue an assignment that requires synchronous planning."""
        from app.services.loop_item_executions.assignment import prepare_assignment

        return self._enqueue(
            db,
            **prepare_assignment(
                self,
                db,
                loop_item_id=loop_item_id,
                cloud_project_id=cloud_project_id,
                agent=agent,
                assigner_user_id=assigner_user_id,
                environment=environment,
                execution_device_id=execution_device_id,
                priority=priority,
                automation_context=automation_context,
                instruction=instruction,
                manager_intent=manager_intent,
            ),
        )

    def enqueue_for_assignment(
        self,
        db: Session,
        *,
        loop_item_id: str,
        cloud_project_id: str,
        agent: ProjectChatAgent,
        assigner_user_id: int,
        environment: str,
        execution_device_id: str | None,
        priority: str | None,
        automation_context: dict[str, Any] | None = None,
        continuation: dict[str, Any] | None = None,
    ) -> LoopItemExecution:
        """Admit authorized work without evaluating its execution readiness."""
        from app.services.loop_item_executions.queued_assignment import (
            enqueue_assignment,
        )

        return enqueue_assignment(
            self,
            db,
            loop_item_id=loop_item_id,
            cloud_project_id=cloud_project_id,
            agent=agent,
            assigner_user_id=assigner_user_id,
            environment=environment,
            execution_device_id=execution_device_id,
            priority=priority,
            automation_context=automation_context,
            continuation=continuation,
        )

    def prepare_queued_assignments(self, db: Session) -> int:
        """Resolve admitted work in the queue consumer, after comment acceptance."""
        from app.services.loop_item_executions.queued_assignment import (
            prepare_queued_assignments,
        )

        return prepare_queued_assignments(self, db)

    def create_for_team_assignment(
        self,
        db: Session,
        *,
        loop_item_id: str,
        cloud_project_id: str,
        team: Kind,
        assigner_user_id: int,
        priority: str | None,
        automation_context: dict[str, Any] | None = None,
    ) -> LoopItemExecution:
        """Create the authoritative run for a Wegent Team assignment."""

        return self._enqueue(
            db,
            loop_item_id=loop_item_id,
            cloud_project_id=cloud_project_id,
            executor_type="wegent_team",
            owner_user_id=assigner_user_id,
            agent_id="",
            team_id=team.id,
            assigner_user_id=assigner_user_id,
            environment="managed",
            execution_device_id=None,
            priority=priority,
            automation_context=automation_context,
            requires_approval=False,
        )

    def enqueue_generic_robot(
        self,
        db: Session,
        *,
        loop_item_id: str,
        cloud_project_id: str,
        runtime_subject_user_id: int,
        runtime_profile: RuntimeProfile | None,
        execution_device_id: str | None,
        model: str | None,
        model_type: str | None,
        model_options: dict[str, str] | None,
        assigner_user_id: int,
        priority: str | None,
        automation_context: dict[str, Any],
    ) -> LoopItemExecution:
        """Queue a workflow AI role whose Runtime is selected independently."""

        metadata = dict(runtime_profile.metadata_json or {}) if runtime_profile else {}
        device_id = (
            str(runtime_profile.device_id or "")
            if runtime_profile
            else str(execution_device_id or "")
        )
        selected_model = str(metadata.get("model") or model or "")
        selected_model_type = metadata.get("model_type") or model_type
        selected_model_options = dict(
            metadata.get("model_options") or model_options or {}
        )
        environment = str(metadata.get("execution_environment") or "")
        if not environment and device_id:
            from app.services.device_service import device_service

            device = device_service.get_device_by_device_id(
                db, user_id=runtime_subject_user_id, device_id=device_id
            )
            device_type = (
                (device.json or {}).get("spec", {}).get("deviceType", "local")
                if device is not None
                else "local"
            )
            environment = "cloud" if device_type in {"cloud", "remote"} else "local"
        environment = environment or "local"
        workspace_binding_required = "workspace_binding" in automation_context
        waiting_runtime = not runtime_configuration_complete(
            execution_device_id=device_id,
            model=selected_model,
            require_model=False,
            workspace_binding_required=workspace_binding_required,
            workspace_binding=automation_context.get("workspace_binding"),
        )
        return self._enqueue(
            db,
            loop_item_id=loop_item_id,
            cloud_project_id=cloud_project_id,
            executor_type="generic_robot",
            owner_user_id=(
                int(runtime_profile.user_id or 0)
                if runtime_profile
                else runtime_subject_user_id
            ),
            agent_id="",
            team_id=None,
            assigner_user_id=assigner_user_id,
            environment=environment,
            execution_device_id=device_id or None,
            priority=priority,
            automation_context=automation_context,
            requires_approval=False,
            runtime_selection={
                "executor_kind": "generic_robot",
                "runtime_source": automation_context.get("runtime_source"),
                "runtime_profile_id": runtime_profile.id if runtime_profile else None,
                "runtime_profile_version": (
                    runtime_profile.version if runtime_profile else None
                ),
                "model": selected_model or None,
                "model_type": selected_model_type,
                "model_options": selected_model_options,
                "workspace_policy": metadata.get("workspace_policy") or "project",
            },
            waiting_runtime=waiting_runtime,
        )

    def _enqueue(
        self,
        db: Session,
        *,
        loop_item_id: str,
        cloud_project_id: str,
        executor_type: str,
        owner_user_id: int,
        agent_id: str,
        team_id: int | None,
        assigner_user_id: int,
        environment: str,
        execution_device_id: str | None,
        priority: str | None,
        automation_context: dict[str, Any] | None,
        requires_approval: bool,
        runtime_selection: dict[str, Any] | None = None,
        waiting_runtime: bool = False,
    ) -> LoopItemExecution:
        """Persist queue identity and its immutable non-secret V2 intent."""

        # A queued run may be resolved from a desktop App registration id that
        # is not unique across active devices. Persisting the canonical logical
        # device id keeps the row claimable by the names the App puller sends.
        if execution_device_id:
            from app.services.device.runtime_route import normalize_execution_device_id

            normalized = normalize_execution_device_id(
                db,
                user_id=owner_user_id,
                submitted_device_id=execution_device_id,
            )
            if normalized:
                execution_device_id = normalized

        task = self.resolve_task_context(
            db,
            execution=LoopItemExecution(
                loop_item_id=loop_item_id,
                cloud_project_id=cloud_project_id,
            ),
            user_id=owner_user_id,
        )
        if task is None:
            raise ValueError(f"Wework execution task '{loop_item_id}' is unavailable")
        context = dict(automation_context or {})
        run_id_value = context.get("run_id")
        automation_run_id = (
            str(run_id_value) if isinstance(run_id_value, (str, int)) else ""
        )
        execution_scope = execution_scope_for(
            loop_item_id=loop_item_id,
            agent_id=agent_id,
            team_id=team_id,
            automation_run_id=automation_run_id,
            assignment_id=(
                context.get("assignment_id")
                if context.get("dispatch_role") == "member"
                else None
            ),
        )
        previous = (
            db.query(LoopItemExecution)
            .filter(LoopItemExecution.execution_scope == execution_scope)
            .order_by(LoopItemExecution.id.desc())
            .first()
        )
        now = utcnow()
        row = LoopItemExecution(
            loop_item_id=loop_item_id,
            cloud_project_id=cloud_project_id,
            executor_owner_user_id=owner_user_id,
            agent_id=agent_id,
            team_id=team_id,
            automation_run_id=automation_run_id,
            execution_environment=environment,
            execution_device_id=execution_device_id or "",
            assigner_user_id=assigner_user_id,
            status=(
                STATUS_WAITING_RUNTIME
                if waiting_runtime
                else STATUS_PENDING_APPROVAL if requires_approval else STATUS_QUEUED
            ),
            priority_weight=priority_weight(priority),
            queued_at=now,
            max_retries=DEFAULT_MAX_RETRIES,
            approval_status="pending" if requires_approval else "",
            execution_note=(
                "Select a model or workspace before this execution can start"
                if waiting_runtime
                else ""
            ),
            execution_payload=self._serialize_execution_intent(
                runtime_selection=runtime_selection or {},
                origin_context=context,
            ),
            attempt_no=(previous.attempt_no + 1 if previous is not None else 1),
            previous_execution_id=(previous.id if previous is not None else 0),
            execution_scope=execution_scope,
            observed_state=OBSERVED_UNCONFIRMED,
            sync_state=SYNC_PENDING,
        )
        from app.services.collaboration_revocation import execution_authorized

        if not execution_authorized(db, row):
            raise HTTPException(
                403, "Execution authorization is revoked or unavailable"
            )
        db.add(row)
        db.flush()
        row.runtime_task_id = execution_runtime_task_id(row)
        if (
            not waiting_runtime
            and executor_type not in {"wegent_team", "collaboration_group_dispatch"}
            and execution_device_id
        ):
            self._persist_runtime_request_intent(db, execution=row)
        self._set_automation_run_status(
            db,
            row,
            (
                "waiting_device"
                if waiting_runtime
                else "pending" if requires_approval else "queued"
            ),
        )
        db.flush()
        # The persisted status checks the runtime first, so the notification
        # has to read the same way when both are true.
        if waiting_runtime:
            notify_execution_lifecycle(
                db,
                execution=row,
                status=STATUS_WAITING_RUNTIME,
            )
        elif requires_approval:
            notify_execution_lifecycle(
                db,
                execution=row,
                status=STATUS_PENDING_APPROVAL,
            )
        else:
            notify_execution_lifecycle(
                db,
                execution=row,
                status=STATUS_QUEUED,
            )
        return row

    @staticmethod
    def _serialize_execution_intent(
        *,
        runtime_selection: dict[str, Any],
        origin_context: dict[str, Any],
        runtime_request: dict[str, Any] | None = None,
    ) -> str:
        validate_non_secret_plugin_configs(
            origin_context.get("project_plugins"),
            field_name="origin_context.project_plugins",
        )
        if runtime_request is not None:
            validate_non_secret_plugin_configs(
                runtime_request.get(
                    "projectPlugins",
                    runtime_request.get("project_plugins"),
                ),
                field_name="runtime_request.projectPlugins",
            )
        value: dict[str, Any] = {
            "schema_version": 2,
            "runtime_selection": runtime_selection,
            "origin_context": origin_context,
        }
        if runtime_selection.get("executor_kind") == "collaboration_group_dispatch":
            value["dispatch_request"] = {"kind": "collaboration_group"}
        if runtime_request is not None:
            value["runtime_request"] = runtime_request
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    def _persist_runtime_request_intent(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
    ) -> RuntimeTaskCreateRequest:
        """Build and persist the one request that both compilers consume."""

        profile, origin_context = self._runtime_profile_and_context(
            db,
            execution=execution,
        )
        task = self.resolve_task_context(
            db,
            execution=execution,
            user_id=execution.executor_owner_user_id,
        )
        if task is None:
            raise WeworkRuntimeConfigurationError(
                f"Execution task '{execution.loop_item_id}' is unavailable"
            )
        request = profile.build_runtime_request(
            db,
            execution_id=execution.id,
            runtime_task_id=(
                execution.runtime_task_id or runtime_task_id_for(execution.id)
            ),
            task=task,
            cloud_project_id=execution.cloud_project_id,
            origin_context=origin_context,
            execution_device_id=execution.execution_device_id or "",
        )
        execution.execution_payload = self._serialize_execution_intent(
            runtime_selection=dict(execution.runtime_selection),
            origin_context=dict(origin_context),
            runtime_request=request.model_dump(by_alias=True, exclude_none=True),
        )
        logger.info(
            "[RuntimeV2] Persisted execution intent: execution_id=%s task_id=%s "
            "environment=%s device_id=%s model=%s model_type=%s project_id=%s "
            "runtime_project_key=%s standalone=%s",
            execution.id,
            request.local_task_id,
            execution.execution_environment,
            request.device_id,
            request.model_id,
            request.model_type,
            request.project_id,
            request.runtime_project_key,
            request.standalone_chat_workspace,
        )
        db.flush()
        return request

    @staticmethod
    def _task_automation_context(
        db: Session, loop_item_id: str
    ) -> tuple[dict[str, Any], str | None]:
        item = db.get(LoopItem, loop_item_id)
        metadata = (
            item.metadata_json if item and isinstance(item.metadata_json, dict) else {}
        )
        automation = metadata.get("automation")
        if not isinstance(automation, dict):
            return {}, None
        context = dict(automation)
        instruction = context.pop("prompt", None)
        return context, str(instruction) if isinstance(instruction, str) else None

    def approve(
        self, db: Session, *, execution_id: int, user_id: int
    ) -> LoopItemExecution:
        """Approve a pending run; only the robot creator may do this."""

        row = self._get_for_creator(db, execution_id, user_id)
        if row.status != STATUS_PENDING_APPROVAL:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Run is not waiting for robot approval"
            )
        now = utcnow()
        origin_context = row.runtime_origin_context
        needs_runtime = (
            not row.assignment_pending
            and not row.uses_runner_routing
            and not row.team_id
            and not runtime_configuration_complete(
                execution_device_id=row.execution_device_id,
                model=row.runtime_selection.get("model"),
                require_model=(
                    row.executor_type != "generic_robot"
                    and row.runtime_selection.get("capability_mode") != "follow_device"
                ),
                workspace_binding_required="workspace_binding" in origin_context,
                workspace_binding=origin_context.get("workspace_binding"),
            )
        )
        row.status = STATUS_WAITING_RUNTIME if needs_runtime else STATUS_QUEUED
        if not needs_runtime:
            row.queued_at = now
        row.approval_status = "approved"
        row.approved_by_user_id = user_id
        row.approved_at = now
        row.execution_note = (
            "Select a model or workspace before this execution can start"
            if needs_runtime
            else ""
        )
        # Do not commit here: callers fold this change into one transaction
        # with their own versioned item update, so a stale-version conflict
        # rolls the approval back instead of half-applying it.
        db.flush()
        db.refresh(row)
        notify_execution_lifecycle(
            db,
            execution=row,
            status=STATUS_WAITING_RUNTIME if needs_runtime else STATUS_QUEUED,
        )
        return row

    def mark_managed_running(
        self,
        db: Session,
        *,
        execution_id: int,
        backend_task_id: int,
    ) -> LoopItemExecution:
        """Record that the ordinary Wegent Team pipeline accepted a board run."""

        now = utcnow()
        updated = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id == execution_id,
                LoopItemExecution.team_id > 0,
                LoopItemExecution.status == STATUS_QUEUED,
                ~LoopItemExecution.assignment_pending,
            )
            .update(
                {
                    "status": STATUS_RUNNING,
                    "backend_task_id": backend_task_id,
                    "started_at": now,
                    "observed_state": OBSERVED_RUNNING,
                    "sync_state": SYNC_IN_SYNC,
                    "observed_at": now,
                    "heartbeat_at": now,
                    "version": LoopItemExecution.version + 1,
                },
                synchronize_session=False,
            )
        )
        if updated != 1:
            db.rollback()
            current = db.get(LoopItemExecution, execution_id)
            if current is None:
                raise RuntimeError("Board Team execution disappeared")
            return current
        running = db.get(LoopItemExecution, execution_id)
        if running is None:
            raise RuntimeError("Board Team execution disappeared")
        activity = self._linked_activity(db, running)
        if activity is not None:
            activity.status = "streaming"
            metadata = dict(activity.metadata_json or {})
            activity.metadata_json = {**metadata, "run_status": "running"}
        # The queued notice already told the assignee the run started; the
        # pipeline accepting it is the same moment, not a second one.
        db.commit()
        db.expire_all()
        row = db.get(LoopItemExecution, execution_id)
        if row is None:
            raise RuntimeError("Board Team execution disappeared")
        self._push_activity_after_commit(db, activity)
        return row

    def reject(
        self,
        db: Session,
        *,
        execution_id: int,
        user_id: int,
        reason: Optional[str] = None,
    ) -> LoopItemExecution:
        """Reject a pending run; only the robot creator may do this."""

        row = self._get_for_creator(db, execution_id, user_id)
        if row.status != STATUS_PENDING_APPROVAL:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Run is not waiting for robot approval"
            )
        now = utcnow()
        row.status = STATUS_CANCELLED
        row.approval_status = "rejected"
        row.rejected_reason = reason or ""
        row.execution_note = self._execution_note(
            reason or "Robot creator rejected the run"
        )
        row.completed_at = now
        row.observed_state = OBSERVED_CANCELLED
        row.sync_state = SYNC_IN_SYNC
        row.observed_at = now
        row.termination_reason = "approval_rejected"
        lock_existing_issue(db, row.loop_item_id)
        self._apply_terminal_projection(
            db,
            execution=row,
            terminal_status=STATUS_CANCELLED,
            content=reason or "AI execution was rejected.",
            error=reason,
            summary_note=reason or "Robot creator rejected the run",
            completed_at=now,
        )
        # Same transaction rule as approve: the caller owns the commit so a
        # concurrent version conflict cannot leave a half-applied rejection.
        db.flush()
        db.refresh(row)
        return row

    @staticmethod
    def _before_start(row: LoopItemExecution) -> bool:
        return row.status in {
            STATUS_WAITING_RUNTIME,
            STATUS_PENDING_APPROVAL,
            STATUS_QUEUED,
        } or (
            row.status == STATUS_CLAIMED
            and not (row.execution_environment == "wegent" and row.runtime_task_id)
            and loop_datetime_value_is_unset(row.start_requested_at)
        )

    def _cancel_before_start(
        self,
        db: Session,
        row: LoopItemExecution,
        note: str | None,
        *,
        commit: bool,
        locked: bool,
    ) -> LoopItemExecution:
        terminal = self._transition_terminal(
            db,
            execution_id=row.id,
            terminal_status=STATUS_CANCELLED,
            note=note,
            content=note or "AI execution was cancelled.",
            error=note,
            commit=commit,
            expected_status=row.status,
            expected_version=row.version,
            observed_state=OBSERVED_CANCELLED,
            observed_at=utcnow(),
            termination_reason="cancelled_before_start",
            locked=row if locked else None,
        )
        if terminal is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Execution not found")
        return terminal

    def revoke_executions(
        self, db: Session, denied: list[tuple[LoopItemExecution, str]]
    ) -> list[PendingCancellation]:
        """Reclassify live attempts under lock before revoking delivery authority."""
        if not denied:
            return []
        reasons = {row.id: reason for row, reason in denied}
        pending = []
        groups: dict[tuple[str, bool], list[LoopItemExecution]] = {}
        for row in lock_issue_executions(db, [execution for execution, _ in denied]):
            if row.status not in ACTIVE_STATUSES or authorization_revoked(row):
                continue
            note = self._execution_note(REVOCATION_NOTE_PREFIX + reasons[row.id])
            if self._before_start(row):
                self._cancel_before_start(db, row, note, commit=False, locked=True)
                continue
            pending.append(row)
            key = (note, row.status == STATUS_CANCEL_REQUESTED)
            groups.setdefault(key, []).append(row)

        # A delivered Start reserves capacity until Runtime confirms the stop.
        # Preserve the original cancellation time when upgrading a manual stop.
        for (note, already_requested), group in groups.items():
            values: dict[str, Any] = {"execution_note": note}
            if not already_requested:
                values.update(
                    status=STATUS_CANCEL_REQUESTED,
                    cancel_requested_at=utcnow(),
                    sync_state=SYNC_PENDING,
                )
            db.query(LoopItemExecution).filter(
                LoopItemExecution.id.in_([row.id for row in group])
            ).update(
                {**values, "version": LoopItemExecution.version + 1},
                synchronize_session=False,
            )
            # Synchronize just the locked rows, without scanning the identity map.
            for row in group:
                for name, value in values.items():
                    set_committed_value(row, name, value)
                set_committed_value(row, "version", row.version + 1)
                db.expire(row, ["updated_at"])
        db.flush()
        return [
            PendingCancellation(row.id, row.status, execution_cancellation_target(row))
            for row in pending
        ]

    def cancel(
        self,
        db: Session,
        *,
        execution_id: int,
        note: Optional[str] = None,
        commit: bool = True,
        expected_status: Optional[str] = None,
        expected_version: Optional[int] = None,
    ) -> LoopItemExecution:
        """Request cancellation without manufacturing a Runtime stop."""
        row = db.get(LoopItemExecution, execution_id)
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Execution not found")
        if row.status in TERMINAL_STATUSES or row.status == STATUS_CANCEL_REQUESTED:
            return row
        if expected_status is not None and row.status != expected_status:
            return row
        if expected_version is not None and row.version != expected_version:
            return row
        if note and note.startswith(REVOCATION_NOTE_PREFIX):
            note = "User cancellation: " + note
        if self._before_start(row):
            return self._cancel_before_start(db, row, note, commit=commit, locked=False)

        now = utcnow()
        updated = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id == execution_id,
                LoopItemExecution.status.in_({STATUS_CLAIMED, STATUS_RUNNING}),
                LoopItemExecution.version == row.version,
            )
            .update(
                {
                    "status": STATUS_CANCEL_REQUESTED,
                    "cancel_requested_at": now,
                    "sync_state": SYNC_PENDING,
                    "execution_note": self._execution_note(
                        note or "Runtime cancellation requested"
                    ),
                    "version": LoopItemExecution.version + 1,
                },
                synchronize_session=False,
            )
        )
        if updated != 1:
            if commit:
                db.rollback()
            current = db.get(LoopItemExecution, execution_id)
            if current is None:
                raise HTTPException(status.HTTP_404_NOT_FOUND, "Execution not found")
            return current
        if commit:
            db.commit()
        current = db.get(LoopItemExecution, execution_id, populate_existing=True)
        if current is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Execution not found")
        if commit:
            self.open_execution_activity(db, execution=current)
            db.refresh(current)
        return current

    def confirm_runtime_cancelled(
        self,
        db: Session,
        *,
        execution_id: int,
        note: Optional[str] = None,
        commit: bool = True,
    ) -> Optional[LoopItemExecution]:
        """Commit cancellation after a terminal Runtime event or trusted snapshot."""

        current = db.get(LoopItemExecution, execution_id)
        if current is not None and current.termination_reason == "stall_timeout":
            return self._transition_terminal(
                db,
                execution_id=execution_id,
                terminal_status=STATUS_FAILED,
                note=note or current.execution_note,
                content=current.execution_note or "Runtime execution stalled",
                error=current.execution_note or "Runtime execution stalled",
                expected_status=STATUS_CANCEL_REQUESTED,
                observed_state=OBSERVED_CANCELLED,
                observed_at=utcnow(),
                termination_reason="stall_timeout",
                commit=commit,
            )
        result = self._transition_terminal(
            db,
            execution_id=execution_id,
            terminal_status=STATUS_CANCELLED,
            note=note,
            content=note or "AI execution was cancelled.",
            expected_status=STATUS_CANCEL_REQUESTED,
            observed_state=OBSERVED_CANCELLED,
            observed_at=utcnow(),
            termination_reason="runtime_cancel_acknowledged",
            commit=commit,
        )
        return result

    # ------------------------------------------------------------------
    # Executor-pulled claiming
    # ------------------------------------------------------------------

    def claim(
        self,
        db: Session,
        *,
        agent_id: str,
        execution_device_id: str,
        environment: str,
        owner_user_id: int,
        runtime_instance_id: str,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
        assigner_filter: Optional[int] = None,
    ) -> Optional[LoopItemExecution]:
        """Atomically claim the next queued run for one robot on one device.

        The Executor calls this only after its local scheduler has an available
        slot. Backend owns queue ordering, eligibility, leases, and the atomic
        CAS; it does not mirror or gate the Executor's local capacity.
        """

        self.prepare_queued_assignments(db)
        submitted_execution_device_id = execution_device_id
        execution_device_ids = _owned_execution_device_ids(
            db,
            owner_user_id=owner_user_id,
            submitted_device_id=execution_device_id,
        )
        canonical_execution_device_id = _canonical_execution_device(
            db,
            owner_user_id=owner_user_id,
            submitted_device_id=execution_device_id,
        )
        query = (
            db.query(LoopItemExecution)
            .filter(
                or_(
                    LoopItemExecution.executor_owner_user_id == owner_user_id,
                    LoopItemExecution.uses_runner_routing,
                ),
                LoopItemExecution.agent_id == agent_id,
                ~LoopItemExecution.assignment_pending,
                or_(
                    and_(
                        LoopItemExecution.execution_device_id.in_(execution_device_ids),
                        LoopItemExecution.execution_environment == environment,
                    ),
                    LoopItemExecution.execution_device_id == "",
                ),
                LoopItemExecution.status == STATUS_QUEUED,
            )
            .order_by(
                LoopItemExecution.priority_weight.desc(),
                LoopItemExecution.queued_at.asc(),
                LoopItemExecution.id.asc(),
            )
        )
        if assigner_filter is not None:
            query = query.filter(LoopItemExecution.assigner_user_id == assigner_filter)
        candidate = next(
            (
                row
                for row in query.all()
                if _execution_is_claimable_by_device(
                    db,
                    execution=row,
                    owner_user_id=owner_user_id,
                    submitted_device_id=execution_device_id,
                )
            ),
            None,
        )
        if candidate is None:
            return None
        if candidate.execution_scope in _occupied_execution_scopes(
            db,
            {candidate.execution_scope} if candidate.execution_scope else set(),
        ):
            return None

        from app.services.device.identity import lock_device_owner
        from app.services.runner_routing import claim_routing

        lock_device_owner(db, owner_user_id)
        runner = resolve_execution_device(
            db, candidate, user_id=owner_user_id, device_id=execution_device_id
        )
        if runner is None or not claim_routing(db, candidate, runner):
            db.rollback()
            return None
        now = utcnow()
        claimed = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id == candidate.id,
                LoopItemExecution.status == STATUS_QUEUED,
            )
            .update(
                {
                    "status": STATUS_CLAIMED,
                    "execution_device_id": (
                        candidate.execution_device_id or canonical_execution_device_id
                    ),
                    "execution_environment": environment,
                    "claimed_at": now,
                    "heartbeat_at": now,
                    "lease_expires_at": now + timedelta(seconds=lease_seconds),
                    "runtime_device_id": submitted_execution_device_id,
                    "runtime_instance_id": runtime_instance_id,
                    "runtime_task_id": execution_runtime_task_id(candidate),
                    "version": LoopItemExecution.version + 1,
                }
            )
        )
        if claimed != 1:
            db.rollback()
            return None
        db.refresh(candidate)
        if candidate.uses_runner_routing:
            from app.services.runner_routing import bind_claimed_runner

            bind_claimed_runner(db, candidate, runner)
        db.commit()
        db.refresh(candidate)
        return candidate

    @execution_resource_scope()
    def claim_next_for_device(
        self,
        db: Session,
        *,
        execution_device_id: str,
        runtime_device_id: Optional[str] = None,
        environment: str,
        runtime_instance_id: str,
        owner_user_id: int,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
    ) -> Optional[LoopItemExecution]:
        """Claim one queued run for a stable execution target."""

        self.prepare_queued_assignments(db)
        submitted_execution_device_id = execution_device_id
        execution_device_ids = _owned_execution_device_ids(
            db,
            owner_user_id=owner_user_id,
            submitted_device_id=execution_device_id,
        )
        canonical_execution_device_id = _canonical_execution_device(
            db,
            owner_user_id=owner_user_id,
            submitted_device_id=execution_device_id,
        )
        queue_filters = (
            or_(
                LoopItemExecution.executor_owner_user_id == owner_user_id,
                LoopItemExecution.uses_runner_routing,
            ),
            or_(
                and_(
                    LoopItemExecution.execution_device_id.in_(execution_device_ids),
                    LoopItemExecution.execution_environment == environment,
                ),
                LoopItemExecution.execution_device_id == "",
            ),
            LoopItemExecution.status == STATUS_QUEUED,
            ~LoopItemExecution.assignment_pending,
        )
        rows = (
            db.query(LoopItemExecution)
            .filter(*queue_filters)
            .order_by(
                LoopItemExecution.priority_weight.desc(),
                LoopItemExecution.queued_at.asc(),
                LoopItemExecution.id.asc(),
            )
            .all()
        )
        rows = [
            row
            for row in rows
            if _execution_is_claimable_by_device(
                db,
                execution=row,
                owner_user_id=owner_user_id,
                submitted_device_id=execution_device_id,
            )
        ]
        occupied_scopes = _occupied_execution_scopes(
            db,
            {row.execution_scope for row in rows if row.execution_scope},
        )
        candidate = _next_claimable_candidate(
            rows,
            occupied_scopes=occupied_scopes,
        )
        if candidate is None:
            return None
        from app.services.device.identity import lock_device_owner
        from app.services.runner_routing import claim_routing

        lock_device_owner(db, owner_user_id)
        runner = resolve_execution_device(
            db, candidate, user_id=owner_user_id, device_id=execution_device_id
        )
        if runner is None or not claim_routing(db, candidate, runner):
            db.rollback()
            return None
        now = utcnow()
        claimed_runtime_device_id = runtime_device_id or submitted_execution_device_id
        claimed = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id == candidate.id,
                LoopItemExecution.status == STATUS_QUEUED,
            )
            .update(
                {
                    "status": STATUS_CLAIMED,
                    "execution_device_id": (
                        candidate.execution_device_id or canonical_execution_device_id
                    ),
                    "execution_environment": environment,
                    "claimed_at": now,
                    "heartbeat_at": now,
                    "lease_expires_at": now + timedelta(seconds=lease_seconds),
                    "runtime_device_id": claimed_runtime_device_id,
                    "runtime_instance_id": runtime_instance_id,
                    "runtime_task_id": execution_runtime_task_id(candidate),
                    "version": LoopItemExecution.version + 1,
                }
            )
        )
        if claimed != 1:
            db.rollback()
            return None
        db.refresh(candidate)
        if candidate.uses_runner_routing:
            from app.services.runner_routing import bind_claimed_runner

            bind_claimed_runner(db, candidate, runner)
        db.commit()
        db.refresh(candidate)
        return candidate

    def mark_start_requested(
        self,
        db: Session,
        *,
        execution_ids: list[int],
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
    ) -> int:
        """Record that a Runtime start command may now be delivered.

        The row stays claimed. Only a Runtime event or a trusted Runtime status
        query may prove that the process is running.
        """

        if not execution_ids:
            return 0
        from app.services.collaboration_revocation import execution_authorized
        from app.services.loop_item_executions.cancellation import (
            request_execution_cancellations,
        )

        denied = []
        authorized_ids = []
        for execution in (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id.in_(execution_ids),
                LoopItemExecution.status == STATUS_CLAIMED,
            )
            .populate_existing()
        ):
            if execution_authorized(db, execution):
                from app.services.loop_item_executions.workday import (
                    permits_execution_start,
                )

                if permits_execution_start(db, execution, utcnow(), commit=False):
                    authorized_ids.append(execution.id)
            else:
                denied.append((execution, "issue_or_resource_unavailable"))
        pending = self.revoke_executions(db, denied)
        now = utcnow()
        updated = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id.in_(authorized_ids),
                LoopItemExecution.status == STATUS_CLAIMED,
                loop_datetime_is_unset(LoopItemExecution.start_requested_at),
            )
            .update(
                {
                    "start_requested_at": now,
                    "heartbeat_at": now,
                    "lease_expires_at": now + timedelta(seconds=lease_seconds),
                    "version": LoopItemExecution.version + 1,
                },
                synchronize_session=False,
            )
        )
        db.flush()
        if updated:
            db.expire_all()
            executions = (
                db.query(LoopItemExecution)
                .filter(
                    LoopItemExecution.id.in_(execution_ids),
                    LoopItemExecution.status == STATUS_CLAIMED,
                )
                .all()
            )
            for execution in executions:
                self._bind_issue_execution_task(db, execution=execution)
        db.commit()
        request_execution_cancellations(pending)
        return updated

    def _bind_issue_execution_task(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
    ) -> None:
        """Create the Issue TaskBinding before Runtime delivery."""

        if not execution.runtime_device_id or not execution.runtime_task_id:
            return
        run, _ = self._automation_run_and_rule(db, execution)
        metadata = (
            run.metadata_json
            if run is not None and isinstance(run.metadata_json, dict)
            else {}
        )
        snapshot = metadata.get("workflow_stage_input")
        stage_snapshot = snapshot if isinstance(snapshot, dict) else None
        workflow_node_id: str | None = None
        if stage_snapshot is not None:
            target = stage_snapshot.get("target_stage")
            workflow_node_id = (
                str(target.get("id") or "") if isinstance(target, dict) else ""
            )
            if not workflow_node_id:
                raise WeworkRuntimeConfigurationError(
                    "Workflow stage execution has no target stage"
                )
        item = db.get(LoopItem, execution.loop_item_id)
        if item is None:
            raise WeworkRuntimeConfigurationError("Issue execution task is unavailable")
        from app.schemas.delivery import LoopItemTaskBind
        from app.services.loop_items.service import loop_item_service

        binding = loop_item_service.bind_execution_task(
            db,
            item_id=item.id,
            values=LoopItemTaskBind(
                deviceId=execution.runtime_device_id,
                taskId=execution_conversation_task_id(execution),
                taskTitle=item.title or "",
                backendTaskId=execution.backend_task_id or None,
                modelSelection=(
                    {
                        "modelName": execution.runtime_selection["model"],
                        "modelType": execution.runtime_selection.get("model_type"),
                        "options": execution.runtime_selection.get("model_options")
                        or {},
                    }
                    if execution.runtime_selection.get("model")
                    else None
                ),
                workflowNodeId=workflow_node_id,
            ),
            user_id=execution.executor_owner_user_id,
            stage_snapshot=stage_snapshot,
            commit=False,
        )
        binding.metadata_json = {
            **(
                binding.metadata_json if isinstance(binding.metadata_json, dict) else {}
            ),
            "workspace_device_id": (
                execution.execution_device_id or execution.runtime_device_id
            ),
        }
        db.flush()

    def request_runtime_start(
        self,
        db: Session,
        *,
        execution_id: int,
        runtime_device_id: str,
        runtime_task_id: str,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
    ) -> Optional[LoopItemExecution]:
        """Fence one App-originated Runtime create before delivery.

        A persisted ``start_requested_at`` separates a claim that is safe to
        return to the queue from a create request that may already have reached
        Runtime. The latter must be reconciled, never guessed or redelivered.
        """

        row = db.get(LoopItemExecution, execution_id)
        if row is None or row.status != STATUS_CLAIMED:
            return None
        if runtime_task_id != execution_runtime_task_id(row):
            return None
        if row.runtime_device_id not in {"", runtime_device_id}:
            return None
        updated = self.mark_start_requested(
            db,
            execution_ids=[execution_id],
            lease_seconds=lease_seconds,
        )
        if updated != 1:
            return None
        db.expire_all()
        return db.get(LoopItemExecution, execution_id)

    def report_runtime_dispatch_unknown(
        self,
        db: Session,
        *,
        execution_id: int,
        runtime_device_id: str,
        runtime_task_id: str,
        error: str,
    ) -> Optional[LoopItemExecution]:
        """Preserve capacity when an App-originated create has no known result.

        Once delivery intent exists, a missing response cannot distinguish a
        rejected request from a lost acceptance response. The execution stays
        claimed and becomes stale so reconciliation, not redelivery, decides.
        """

        row = db.get(LoopItemExecution, execution_id)
        if row is None:
            return None
        if (
            row.status != STATUS_CLAIMED
            or loop_datetime_value_is_unset(row.start_requested_at)
            or row.runtime_device_id != runtime_device_id
            or row.runtime_task_id != runtime_task_id
        ):
            return row
        return self.mark_dispatch_unknown(
            db,
            execution_id=execution_id,
            error=error,
        )

    def fail_runtime_preflight(
        self,
        db: Session,
        *,
        execution_id: int,
        error: str,
        note: Optional[str] = None,
    ) -> Optional[LoopItemExecution]:
        """Fail only while Runtime delivery is provably impossible."""

        row = db.get(LoopItemExecution, execution_id)
        if row is None:
            return None
        if (
            row.status != STATUS_CLAIMED
            or not loop_datetime_value_is_unset(row.start_requested_at)
            or row.observed_state != OBSERVED_UNCONFIRMED
        ):
            return row
        return self.fail(
            db,
            execution_id=row.id,
            error=error,
            note=note or "runtime_preflight_failed",
            requeue=False,
            expected_status=STATUS_CLAIMED,
            expected_version=row.version,
        )

    # ------------------------------------------------------------------
    # Runtime write-back
    # ------------------------------------------------------------------

    def heartbeat(
        self,
        db: Session,
        *,
        execution_id: int,
        runtime_device_id: Optional[str] = None,
        runtime_task_id: Optional[str] = None,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
    ) -> Optional[LoopItemExecution]:
        """Extend the control-plane lease without asserting Runtime liveness."""

        row = db.get(LoopItemExecution, execution_id)
        if row is None or row.status not in CAPACITY_STATUSES:
            return None
        expected_task_id = execution_runtime_task_id(row)
        if runtime_task_id and runtime_task_id != expected_task_id:
            logger.warning(
                "[LoopItemExecution] Rejected heartbeat Runtime identity mismatch "
                "execution=%s expected=%s incoming=%s",
                row.id,
                expected_task_id,
                runtime_task_id,
            )
            return None
        if runtime_device_id and row.runtime_device_id not in {"", runtime_device_id}:
            logger.warning(
                "[LoopItemExecution] Rejected heartbeat device mismatch "
                "execution=%s expected=%s incoming=%s",
                row.id,
                row.runtime_device_id,
                runtime_device_id,
            )
            return None
        now = utcnow()
        row.heartbeat_at = now
        row.lease_expires_at = now + timedelta(seconds=lease_seconds)
        if runtime_device_id:
            row.runtime_device_id = runtime_device_id
        if runtime_task_id:
            row.runtime_task_id = expected_task_id
        db.commit()
        db.refresh(row)
        return row

    def confirm_runtime_accepted(
        self,
        db: Session,
        *,
        execution_id: int,
        runtime_device_id: str,
        runtime_task_id: str,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
        commit: bool = True,
    ) -> Optional[LoopItemExecution]:
        """Record Runtime acceptance without claiming that execution has started."""

        row = db.get(LoopItemExecution, execution_id)
        if row is None or row.status != STATUS_CLAIMED:
            return None
        if runtime_task_id != execution_runtime_task_id(row):
            return None
        if row.runtime_device_id not in {"", runtime_device_id}:
            return None
        now = utcnow()
        row.runtime_device_id = runtime_device_id
        row.runtime_task_id = runtime_task_id
        if loop_datetime_value_is_unset(row.start_requested_at):
            row.start_requested_at = now
        row.observed_state = OBSERVED_ACCEPTED
        row.sync_state = SYNC_IN_SYNC
        row.error_message = ""
        row.termination_reason = ""
        row.observed_at = now
        row.heartbeat_at = now
        row.lease_expires_at = now + timedelta(seconds=lease_seconds)
        row.version += 1
        if commit:
            db.commit()
            db.refresh(row)
        else:
            db.flush()
        return row

    def accept_runtime_and_open_activity(
        self,
        db: Session,
        *,
        execution_id: int,
        runtime_device_id: str,
        runtime_task_id: str,
        prompt: Optional[str],
    ) -> Optional[LoopItemExecution]:
        """Commit Runtime acceptance and its activity projection together."""

        try:
            from app.services.loop_items.locking import lock_execution_issue

            lock_execution_issue(db, execution_id)
            row = self.confirm_runtime_accepted(
                db,
                execution_id=execution_id,
                runtime_device_id=runtime_device_id,
                runtime_task_id=runtime_task_id,
                commit=False,
            )
            if row is None:
                db.rollback()
                return None
            view = self.open_execution_activity(
                db,
                execution=row,
                prompt=prompt,
                commit=False,
                push=False,
            )
            db.commit()
        except Exception:
            db.rollback()
            raise
        db.refresh(row)
        if view is not None:
            from app.services.project_chat.push import push_project_chat_message

            push_project_chat_message(view.model_dump(by_alias=True))
        return row

    def execution_for_runtime(
        self,
        db: Session,
        *,
        runtime_device_id: str,
        runtime_task_id: str,
        owner_user_id: int | None = None,
        include_initial_manager: bool = False,
    ) -> Optional[LoopItemExecution]:
        """Resolve a Runtime identity; activity recovery may include its manager.

        Lifecycle write-back keeps exact dispatch identities so finishing the
        manager conversation cannot settle its parent group execution.
        """

        device_ids = runtime_device_identity_ids(
            db,
            runtime_device_id,
            owner_user_id=owner_user_id,
        )
        if not device_ids:
            return None
        task_ids = {runtime_task_id}
        if include_initial_manager and runtime_task_id.endswith("-manager-initial"):
            task_ids.add(runtime_task_id.removesuffix("-manager-initial"))
        query = db.query(LoopItemExecution).filter(
            LoopItemExecution.runtime_device_id.in_(device_ids),
            LoopItemExecution.runtime_task_id.in_(task_ids),
            LoopItemExecution.status.in_(CAPACITY_STATUSES),
        )
        if owner_user_id is not None:
            query = query.filter(
                LoopItemExecution.executor_owner_user_id == owner_user_id
            )
        query = query.order_by(LoopItemExecution.id.desc())
        if not include_initial_manager:
            return query.first()
        return next(
            (
                row
                for row in query.all()
                if runtime_task_id
                in {row.runtime_task_id, execution_conversation_task_id(row)}
            ),
            None,
        )

    def reconciled_activity_for_runtime(
        self,
        db: Session,
        *,
        runtime_device_id: str,
        runtime_task_id: str,
        turn_id: object,
        owner_user_id: int | None = None,
    ) -> Optional[ProjectChatMessage]:
        """Return an outcome-only activity owned by a terminal execution.

        A reconciliation can elect the terminal execution before the final
        Runtime event arrives. The execution is then no longer active, so the
        delayed final text must be matched through the execution aggregate
        instead of the streaming-activity query. A delayed event is eligible
        only when its turn is bound to the activity or deterministically owned
        by the execution, so an older turn cannot overwrite a later one.
        """

        if not isinstance(turn_id, str) or not turn_id:
            logger.info(
                "[LoopItemExecution] Refused delayed completion without a turn "
                "device=%s task=%s",
                runtime_device_id,
                runtime_task_id,
            )
            return None
        device_ids = runtime_device_identity_ids(
            db,
            runtime_device_id,
            owner_user_id=owner_user_id,
        )
        if not device_ids:
            return None
        query = db.query(LoopItemExecution).filter(
            LoopItemExecution.runtime_device_id.in_(device_ids),
            LoopItemExecution.runtime_task_id == runtime_task_id,
            LoopItemExecution.status == STATUS_COMPLETED,
        )
        if owner_user_id is not None:
            query = query.filter(
                LoopItemExecution.executor_owner_user_id == owner_user_id
            )
        executions = query.order_by(LoopItemExecution.id.desc()).all()
        for execution in executions:
            activity = self._linked_activity(db, execution)
            if activity is None or activity.status != "completed":
                continue
            if (activity.content or "").strip() not in {"", "Runtime reconciled"}:
                continue
            metadata = (
                activity.metadata_json
                if isinstance(activity.metadata_json, dict)
                else {}
            )
            bound_turn_id = metadata.get("runtime_turn_id")
            logger.info(
                "[LoopItemExecution] Delayed completion candidate execution=%s "
                "activity=%s bound_turn=%s requested_turn=%s request_turn=%s",
                execution.id,
                activity.message_id,
                bound_turn_id,
                turn_id,
                execution_runtime_turn_id(execution),
            )
            if isinstance(bound_turn_id, str) and bound_turn_id:
                if bound_turn_id == turn_id:
                    return activity
                continue
            if execution_runtime_turn_id(execution) == turn_id:
                return activity
        logger.info(
            "[LoopItemExecution] Refused unassociated delayed completion "
            "device=%s task=%s turn=%s",
            runtime_device_id,
            runtime_task_id,
            turn_id,
        )
        return None

    def open_execution_activity(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        prompt: Optional[str] = None,
        commit: bool = True,
        push: bool = True,
    ) -> Optional[object]:
        """Open the reviewable AI activity for a claimed or running attempt.

        The runtime identity is bound at claim time, so every execution channel
        (cloud RPC and the local App puller) opens exactly one streaming
        message before any runtime event can arrive. The project chat service
        key is (project, task, agent, runtime ids), making this idempotent.
        """

        lock_existing_issue(db, execution.loop_item_id)
        current = db.get(
            LoopItemExecution,
            execution.id,
            populate_existing=True,
        )
        if (
            current is None
            or current.status not in CAPACITY_STATUSES
            or authorization_revoked(current)
        ):
            logger.info(
                "[LoopItemExecution] Activity open skipped for inactive "
                "execution=%s status=%s",
                execution.id,
                current.status if current is not None else "missing",
            )
            return None
        execution = current
        if not execution.runtime_device_id or not execution.runtime_task_id:
            return None
        conversation_task_id = execution_conversation_task_id(execution)
        import uuid

        from app.services.project_chat.service import project_chat_service

        existing_streaming = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.runtime_device_id == execution.runtime_device_id,
                ProjectChatMessage.runtime_task_id == conversation_task_id,
                ProjectChatMessage.sender_type == "agent",
                ProjectChatMessage.status.in_(["pending", "streaming"]),
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .count()
        )
        logger.info(
            "[LoopItemExecution] Open activity execution=%s runtime_task_id=%s "
            "existing_streaming=%s",
            execution.id,
            execution.runtime_task_id,
            existing_streaming,
        )
        try:
            profile, origin_context = self._runtime_profile_and_context(
                db, execution=execution
            )
        except WeworkRuntimeConfigurationError:
            logger.exception(
                "[LoopItemExecution] Activity open failed: unavailable runtime "
                "configuration execution=%s",
                execution.id,
            )
            return None
        activity_status = (
            "streaming" if execution.status == STATUS_RUNNING else "pending"
        )
        run_status = (
            "running"
            if execution.status == STATUS_RUNNING
            else (
                "cancelling"
                if execution.status == STATUS_CANCEL_REQUESTED
                else "starting"
            )
        )
        row = self._linked_activity(db, execution)
        if row is not None and row.status in {
            "completed",
            "failed",
            "cancelled",
        }:
            logger.info(
                "[LoopItemExecution] Activity open preserved terminal projection "
                "execution=%s message=%s status=%s",
                execution.id,
                row.message_id,
                row.status,
            )
            return project_chat_service.to_view(row, db=db)
        if (
            execution.status == STATUS_CLAIMED
            and row is not None
            and row.status == "streaming"
            and row.runtime_device_id == execution.runtime_device_id
            and row.runtime_task_id == conversation_task_id
            and (row.metadata_json or {}).get("execution_id") == execution.id
            and (row.metadata_json or {}).get("run_status") == "running"
        ):
            # A claimed group may already have a running manager conversation.
            activity_status = "streaming"
            run_status = "running"
            logger.info(
                "[LoopItemExecution] Activity open preserved running conversation "
                "execution=%s message=%s runtime_task=%s",
                execution.id,
                row.message_id,
                conversation_task_id,
            )
        if row is None:
            task = db.get(LoopItem, execution.loop_item_id)
            if (
                task is not None
                and task.status == "completed"
                and status_automation_target(origin_context) != "completed"
            ):
                logger.info(
                    "[LoopItemExecution] Activity open skipped for completed "
                    "Issue execution=%s task=%s",
                    execution.id,
                    execution.loop_item_id,
                )
                return None
            message_id = (
                str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())
            )
            row = ProjectChatMessage(
                message_id=message_id,
                client_message_id=message_id,
                project_id=execution.cloud_project_id,
                task_id=execution.loop_item_id,
                sender_type="agent",
                sender_id=execution.agent_id
                or f"{execution.executor_type}:{execution.automation_run_id}",
                sender_name=profile.display_name,
                message_type="agent_chunk",
                content="",
                metadata_json={},
                agent_id=execution.agent_id or "",
                status=activity_status,
            )
            db.add(row)
            db.flush()
        metadata = dict(row.metadata_json or {})
        metadata.update(
            {
                "run_status": run_status,
                "execution_id": execution.id,
                "executor_type": execution.executor_type,
                "executor_ref": execution.agent_id
                or self._automation_rule_id(db, execution),
                "automation_run_id": execution.automation_run_id,
                "model": profile.model or None,
                "dispatch_role": origin_context.get("dispatch_role"),
                "workflow_task_title": origin_context.get("workflow_task_title"),
                "workflow_stage_id": origin_context.get("workflow_stage_id"),
                "coordination_round_id": origin_context.get("coordination_round_id"),
            }
        )
        row.message_type = "agent_chunk"
        row.metadata_json = metadata
        row.runtime_device_id = execution.runtime_device_id
        row.runtime_task_id = conversation_task_id
        row.runtime_activity_key = project_chat_service._runtime_activity_key(
            execution.runtime_device_id,
            conversation_task_id,
            row.trigger_message_id or "",
        )
        row.status = activity_status
        agent = (
            db.get(ProjectChatAgent, execution.agent_id) if execution.agent_id else None
        )
        if execution.status == STATUS_RUNNING:
            visible_prompt = prompt or profile.user_input(
                project_id=execution.cloud_project_id,
                task_id=execution.loop_item_id,
                execution_id=execution.id,
            )
            project_chat_service._set_task_ai_state(
                db,
                row=row,
                trigger=None,
                agent=agent,
                status_value="running",
                prompt=visible_prompt,
                user_id=execution.executor_owner_user_id,
            )
        if commit:
            db.commit()
            db.refresh(row)
        else:
            db.flush()
        view = project_chat_service.to_view(row, db=db)
        if push:
            from app.services.project_chat.push import push_project_chat_message

            push_project_chat_message(view.model_dump(by_alias=True))
        return view

    def close_placeholder_activity(
        self, db: Session, *, execution: LoopItemExecution
    ) -> None:
        """Return a linked activity card to queued state after a retry."""

        linked = self._apply_requeued_projection(db, execution=execution)
        db.commit()
        self._push_activity_after_commit(db, linked)

    def complete(
        self,
        db: Session,
        *,
        execution_id: int,
        note: Optional[str] = None,
        content: Optional[str] = None,
        expected_status: Optional[str] = None,
        expected_version: Optional[int] = None,
        observed_at: Optional[datetime] = None,
        event_seq: Optional[int] = None,
        reconciled: bool = False,
        commit: bool = True,
        termination_reason: str = "runtime_succeeded",
    ) -> Optional[LoopItemExecution]:
        """Mark a run completed and release its device slot."""

        result = self._transition_terminal(
            db,
            execution_id=execution_id,
            terminal_status=STATUS_COMPLETED,
            note=note,
            content=content if content is not None else note,
            expected_status=expected_status,
            expected_version=expected_version,
            observed_state=OBSERVED_SUCCEEDED,
            observed_at=observed_at,
            event_seq=event_seq,
            termination_reason=termination_reason,
            reconciled=reconciled,
            commit=commit,
        )
        return result

    def fail(
        self,
        db: Session,
        *,
        execution_id: int,
        error: str,
        note: Optional[str] = None,
        requeue: bool = False,
        requeue_infra: bool = False,
        expected_status: Optional[str] = None,
        expected_version: Optional[int] = None,
        observed_at: Optional[datetime] = None,
        event_seq: Optional[int] = None,
        termination_reason: str = "runtime_failed",
    ) -> Optional[LoopItemExecution]:
        """Mark a run failed, requeue it when retries remain, or requeue it
        after a transient infrastructure failure.

        ``requeue_infra`` covers device/transport failures (device offline,
        emit rejected, executor session start timeout). Such failures must not
        consume ``retry_attempt``: the device may come back at any moment, and
        the run should stay queued for the next scan instead of terminally
        failing after one or two attempts.
        """

        row = db.get(
            LoopItemExecution,
            execution_id,
            options=(
                load_only(LoopItemExecution.loop_item_id, LoopItemExecution.status),
            ),
        )
        if row is None or row.status in TERMINAL_STATUSES:
            return row
        now = utcnow()
        if not requeue_infra:
            # Retry eligibility and the terminal outcome must use the same authority.
            current = lock_execution_for_update(db, execution_id)
            if current is None or current.status in TERMINAL_STATUSES:
                db.rollback()
                return db.get(LoopItemExecution, execution_id)
            retry_allowed = (
                requeue
                and current.status != STATUS_CANCEL_REQUESTED
                and current.retry_attempt < current.max_retries
            )
            previous = self._transition_terminal(
                db,
                execution_id=execution_id,
                locked=current,
                terminal_status=STATUS_FAILED,
                note=note,
                content=error,
                error=error,
                commit=not retry_allowed,
                expected_status=expected_status,
                expected_version=expected_version,
                observed_state=OBSERVED_FAILED,
                observed_at=observed_at,
                event_seq=event_seq,
                termination_reason=termination_reason,
            )
            if not retry_allowed:
                return previous
            if previous is None or previous.status != STATUS_FAILED:
                db.rollback()
                return db.get(LoopItemExecution, execution_id)
            retry = self._new_retry_attempt(previous, queued_at=now)
            db.add(retry)
            db.flush()
            retry.runtime_task_id = execution_runtime_task_id(retry)
            self._set_automation_run_status(db, retry, "queued")
            db.commit()
            db.refresh(retry)
            self.publish_terminal_projection(db, previous)
            return retry

        if row.status == STATUS_CANCEL_REQUESTED:
            return row
        values: dict[str, Any] = {
            "status": STATUS_QUEUED,
            "queued_at": now,
            "lease_expires_at": EPOCH_TIME,
            "error_message": self._error_text(error)[:2000],
            "version": LoopItemExecution.version + 1,
            "start_requested_at": EPOCH_TIME,
            "observed_state": OBSERVED_UNCONFIRMED,
            "observed_at": EPOCH_TIME,
            "sync_state": SYNC_PENDING,
            "termination_reason": "",
        }
        if note:
            values["execution_note"] = self._execution_note(note)
        query = db.query(LoopItemExecution).filter(
            LoopItemExecution.id == execution_id,
            LoopItemExecution.status.in_(ACTIVE_STATUSES - {STATUS_CANCEL_REQUESTED}),
        )
        if expected_status is not None:
            query = query.filter(LoopItemExecution.status == expected_status)
        if expected_version is not None:
            query = query.filter(LoopItemExecution.version == expected_version)
        updated = query.update(values, synchronize_session=False)
        if updated != 1:
            db.rollback()
            return db.get(LoopItemExecution, execution_id)

        try:
            db.expire_all()
            row = db.get(LoopItemExecution, execution_id)
            if row is None:
                raise RuntimeError(
                    f"Requeued execution disappeared after CAS: {execution_id}"
                )
            activity = self._apply_requeued_projection(db, execution=row)
            db.commit()
        except Exception:
            db.rollback()
            raise
        db.refresh(row)
        self._push_activity_after_commit(db, activity)
        return row

    @staticmethod
    def _new_retry_attempt(
        previous: LoopItemExecution, *, queued_at: datetime
    ) -> LoopItemExecution:
        """Create an isolated attempt after Runtime proved the old one ended."""

        return LoopItemExecution(
            loop_item_id=previous.loop_item_id,
            cloud_project_id=previous.cloud_project_id,
            executor_owner_user_id=previous.executor_owner_user_id,
            agent_id=previous.agent_id,
            team_id=previous.team_id,
            backend_task_id=None,
            automation_run_id=previous.automation_run_id,
            execution_environment=previous.execution_environment,
            execution_device_id=previous.execution_device_id,
            assigner_user_id=previous.assigner_user_id,
            status=STATUS_QUEUED,
            priority_weight=previous.priority_weight,
            queued_at=queued_at,
            attempt_no=previous.attempt_no + 1,
            previous_execution_id=previous.id,
            execution_scope=previous.execution_scope,
            observed_state=OBSERVED_UNCONFIRMED,
            sync_state=SYNC_PENDING,
            retry_attempt=previous.retry_attempt + 1,
            max_retries=previous.max_retries,
            approval_status="approved" if previous.approval_status else "",
            approved_by_user_id=previous.approved_by_user_id,
            approved_at=previous.approved_at,
            execution_note=previous.execution_note,
            execution_payload=LoopItemExecutionService._serialize_execution_intent(
                runtime_selection=dict(previous.runtime_selection),
                origin_context=dict(previous.runtime_origin_context),
            ),
        )

    def mark_dispatch_unknown(
        self,
        db: Session,
        *,
        execution_id: int,
        error: str,
    ) -> Optional[LoopItemExecution]:
        """Preserve capacity when Start may have succeeded but no proof arrived."""

        row = db.get(LoopItemExecution, execution_id)
        if row is None or row.status not in CAPACITY_STATUSES:
            return row
        updated = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id == execution_id,
                LoopItemExecution.version == row.version,
                LoopItemExecution.status.in_(CAPACITY_STATUSES),
            )
            .update(
                {
                    "sync_state": SYNC_STALE,
                    "error_message": self._error_text(error)[:2000],
                    "termination_reason": "start_confirmation_timeout",
                    "version": LoopItemExecution.version + 1,
                },
                synchronize_session=False,
            )
        )
        if updated != 1:
            db.rollback()
            return db.get(LoopItemExecution, execution_id)
        db.commit()
        db.expire_all()
        return db.get(LoopItemExecution, execution_id)

    def _transition_terminal(
        self,
        db: Session,
        *,
        execution_id: int,
        terminal_status: str,
        note: Optional[str],
        content: Optional[str],
        error: Optional[str] = None,
        commit: bool = True,
        expected_status: Optional[str] = None,
        expected_version: Optional[int] = None,
        observed_state: Optional[str] = None,
        observed_at: Optional[datetime] = None,
        event_seq: Optional[int] = None,
        termination_reason: Optional[str] = None,
        reconciled: bool = False,
        locked: LoopItemExecution | None = None,
    ) -> Optional[LoopItemExecution]:
        """Atomically choose and project the first terminal outcome.

        The execution row is the aggregate root. A conditional update elects
        exactly one terminal writer; that writer projects the same outcome to
        the automation run and activity in the same transaction. Losing
        writers reload the durable winner and perform no side effects.
        """

        if terminal_status not in TERMINAL_STATUSES:
            raise ValueError(f"Unsupported terminal status: {terminal_status}")
        current = (
            locked
            if locked is not None
            else lock_execution_for_update(db, execution_id)
        )
        if current is None:
            return None
        if current.id != execution_id:
            raise ValueError("Mismatched locked execution")
        if current.status == STATUS_CANCEL_REQUESTED and authorization_revoked(current):
            # Preserve the observed runtime outcome separately from delivery authority.
            terminal_status = STATUS_CANCELLED
            termination_reason = "authorization_revoked"
            note = content = error = None
            reconciled = False
        now = utcnow()
        values: dict[str, Any] = {
            "status": terminal_status,
            "completed_at": now,
            "lease_expires_at": EPOCH_TIME,
            "version": LoopItemExecution.version + 1,
        }
        if observed_state is not None:
            values["observed_state"] = observed_state
            values["sync_state"] = SYNC_IN_SYNC
            values["observed_at"] = observed_at or now
        if event_seq is not None:
            values["last_event_seq"] = event_seq
        if termination_reason is not None:
            values["termination_reason"] = termination_reason
        if terminal_status == STATUS_FAILED:
            values["error_message"] = self._error_text(error or content or "")[:2000]
        else:
            values["error_message"] = ""
        if note:
            values["execution_note"] = self._execution_note(note)

        query = db.query(LoopItemExecution).filter(
            LoopItemExecution.id == execution_id,
            (
                LoopItemExecution.status == expected_status
                if expected_status is not None
                else LoopItemExecution.status.in_(ACTIVE_STATUSES)
            ),
        )
        if expected_version is not None:
            query = query.filter(LoopItemExecution.version == expected_version)
        if event_seq is not None:
            query = query.filter(LoopItemExecution.last_event_seq < event_seq)
        updated = query.update(values, synchronize_session=False)
        if updated != 1:
            if commit:
                # End a potentially stale REPEATABLE READ snapshot before
                # loading the concurrent winner.
                db.rollback()
                return db.get(LoopItemExecution, execution_id)
            # A caller-owned transaction may already hold the LoopItem lock.
            # Do not release it on a terminal race. FOR UPDATE is a current
            # read under MySQL REPEATABLE READ, so it observes the durable
            # winner while retaining every lock owned by this transaction.
            return (
                db.query(LoopItemExecution)
                .filter(LoopItemExecution.id == execution_id)
                .populate_existing()
                .with_for_update()
                .one_or_none()
            )

        try:
            execution = db.get(LoopItemExecution, execution_id, populate_existing=True)
            if execution is None:
                raise RuntimeError(
                    f"Terminal execution disappeared after CAS: {execution_id}"
                )
            activity = self._apply_terminal_projection(
                db,
                execution=execution,
                terminal_status=terminal_status,
                content=content,
                error=error,
                summary_note=note,
                completed_at=now,
                reconciled=reconciled,
            )
            if not authorization_revoked(execution):
                notify_execution_lifecycle(
                    db,
                    execution=execution,
                    status=terminal_status,
                    content=content or error or "",
                )
            if commit:
                db.commit()
        except Exception:
            if commit:
                db.rollback()
            raise

        if commit:
            db.refresh(execution)
            self._push_activity_after_commit(db, activity)
        logger.info(
            "[LoopItemExecution] Terminal transition execution=%s status=%s "
            "expected_status=%s expected_version=%s reason=%s event_seq=%s "
            "reconciled=%s device=%s task=%s committed=%s content_length=%s",
            execution_id,
            terminal_status,
            expected_status,
            expected_version,
            termination_reason,
            event_seq,
            reconciled,
            execution.runtime_device_id,
            execution.runtime_task_id,
            commit,
            len(content or ""),
        )
        return execution

    def publish_terminal_projection(
        self, db: Session, execution: LoopItemExecution
    ) -> None:
        """Broadcast a terminal projection after its caller-owned commit."""

        activity = self._linked_activity(db, execution)
        self._push_activity_after_commit(db, activity)

    def reconcile_automation_run_projection(
        self,
        db: Session,
        *,
        run_id: str,
    ) -> bool:
        """Repair a run whose newest execution already has a terminal outcome.

        ``LoopItemExecution`` is the execution aggregate root. The automation
        run and activity are durable projections of its newest execution. This
        method is intentionally idempotent so a healthy worker can repair a
        write interrupted by an older process or a crash without reopening or
        rewriting the terminal execution.
        """

        from app.models.delivery import ProjectAutomationRun

        run = db.get(ProjectAutomationRun, run_id)
        if run is None:
            return False
        execution = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.automation_run_id == run_id,
                LoopItemExecution.owns_automation_run,
            )
            .order_by(LoopItemExecution.id.desc())
            .first()
        )
        if execution is None or execution.status not in TERMINAL_STATUSES:
            return False
        lock_existing_issue(db, execution.loop_item_id)
        activity = self._linked_activity(db, execution)
        before = self._projection_fingerprint(run, activity)
        content, error = self._terminal_projection_content(execution)
        projected = self._apply_terminal_projection(
            db,
            execution=execution,
            terminal_status=execution.status,
            content=content,
            error=error,
            summary_note=execution.execution_note or None,
            completed_at=(
                execution.completed_at
                if not loop_datetime_value_is_unset(execution.completed_at)
                else utcnow()
            ),
        )
        if before == self._projection_fingerprint(run, projected):
            return False
        db.commit()
        db.refresh(execution)
        self._push_activity_after_commit(db, projected)
        logger.warning(
            "[LoopItemExecutions] Reconciled terminal automation projection "
            "run=%s execution=%s execution_status=%s run_status=%s",
            run_id,
            execution.id,
            execution.status,
            run.status,
        )
        return True

    def reconcile_terminal_automation_projections(
        self,
        db: Session,
        *,
        run_ids: Collection[str] | None = None,
        limit: int = 100,
    ) -> int:
        """Repair active automation runs backed by terminal executions."""

        from app.models.delivery import ProjectAutomationRun

        normalized_run_ids = (
            {str(run_id) for run_id in run_ids if str(run_id)}
            if run_ids is not None
            else None
        )
        if normalized_run_ids == set():
            return 0
        latest_query = db.query(
            LoopItemExecution.automation_run_id.label("automation_run_id"),
            func.max(LoopItemExecution.id).label("execution_id"),
        ).filter(LoopItemExecution.owns_automation_run)
        if normalized_run_ids is not None:
            latest_query = latest_query.filter(
                LoopItemExecution.automation_run_id.in_(normalized_run_ids)
            )
        latest_executions = latest_query.group_by(
            LoopItemExecution.automation_run_id
        ).subquery()
        candidate_run_ids = [
            str(run_id)
            for (run_id,) in (
                db.query(ProjectAutomationRun.id)
                .join(
                    latest_executions,
                    latest_executions.c.automation_run_id == ProjectAutomationRun.id,
                )
                .join(
                    LoopItemExecution,
                    LoopItemExecution.id == latest_executions.c.execution_id,
                )
                .filter(
                    ProjectAutomationRun.status.notin_(TERMINAL_RUN_STATUSES),
                    LoopItemExecution.status.in_(TERMINAL_STATUSES),
                )
                .limit(limit)
                .all()
            )
        ]
        repaired = 0
        for run_id in candidate_run_ids:
            if self.reconcile_automation_run_projection(db, run_id=run_id):
                repaired += 1
        return repaired

    @staticmethod
    def _projection_fingerprint(
        run: object, activity: ProjectChatMessage | None
    ) -> tuple[object, ...]:
        activity_metadata = (
            activity.metadata_json
            if activity is not None and isinstance(activity.metadata_json, dict)
            else {}
        )
        return (
            getattr(run, "status", None),
            getattr(run, "description", None),
            getattr(run, "completed_at", None),
            getattr(activity, "status", None),
            getattr(activity, "message_type", None),
            getattr(activity, "content", None),
            activity_metadata.get("run_status"),
            activity_metadata.get("error"),
        )

    @staticmethod
    def _terminal_projection_content(
        execution: LoopItemExecution,
    ) -> tuple[str, str | None]:
        if execution.status == STATUS_FAILED:
            error = execution.error_message or "Automation execution failed"
            return error, error
        if execution.status == STATUS_CANCELLED:
            return execution.execution_note or "Automation run cancelled", None
        return execution.execution_note or "Automation run completed", None

    def _apply_terminal_projection(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        terminal_status: str,
        content: Optional[str],
        error: Optional[str],
        summary_note: Optional[str],
        completed_at: datetime,
        reconciled: bool = False,
    ) -> ProjectChatMessage | None:
        """Apply the elected execution outcome without committing or pushing."""

        from app.models.delivery import ProjectAutomationRun
        from app.services.project_chat.service import project_chat_service

        activity = self._linked_activity(db, execution)
        revoked = authorization_revoked(execution)
        if revoked:
            content = error = summary_note = None
        if activity is not None:
            if revoked:
                activity.content = ""
            project_chat_service._record_runtime_sequence(
                activity, execution.last_event_seq
            )
            project_chat_service._finish_activity(
                db,
                activity,
                status_value=terminal_status,
                content=content,
                error=error,
            )
            metadata = dict(activity.metadata_json or {})
            if reconciled:
                # Outcome-only observations must retain eligibility for the
                # matching final event to supply text after this transaction.
                metadata.setdefault("runtime_completed_at", completed_at.isoformat())
            activity.metadata_json = {
                **metadata,
                "run_status": terminal_status,
            }
            for child in self._linked_subagent_activities(db, activity):
                if child.status in {
                    STATUS_COMPLETED,
                    STATUS_FAILED,
                    STATUS_CANCELLED,
                    "canceled",
                }:
                    continue
                project_chat_service._record_runtime_sequence(
                    child, execution.last_event_seq
                )
                if revoked:
                    child.content = ""
                child.status = terminal_status
                child.message_type = "text"
                child_metadata = dict(child.metadata_json or {})
                child.metadata_json = {
                    **child_metadata,
                    "run_status": terminal_status,
                    "subagent_status": terminal_status,
                }

        if execution.owns_automation_run:
            run = db.get(ProjectAutomationRun, execution.automation_run_id)
            if run is not None:
                run_status = {
                    STATUS_COMPLETED: "succeeded",
                    STATUS_FAILED: "failed",
                    STATUS_CANCELLED: "cancelled",
                }[terminal_status]
                summary = summary_note
                if terminal_status == STATUS_FAILED:
                    summary = error or summary_note
                description = (
                    str(summary).strip()[:2000] if summary else f"Run {run_status}."
                )
                if (
                    run.status != run_status
                    or run.description != description
                    or run.completed_at != completed_at
                ):
                    run.status = run_status
                    run.description = description
                    run.completed_at = completed_at
                    run.version += 1
        return activity

    def _apply_requeued_projection(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
    ) -> ProjectChatMessage | None:
        """Project an elected retry to its run and reusable activity card."""

        from app.models.delivery import ProjectAutomationRun

        linked = self._linked_activity(db, execution)
        if linked is not None:
            metadata = dict(linked.metadata_json or {})
            linked.metadata_json = {**metadata, "run_status": STATUS_QUEUED}
            linked.status = "pending"
            linked.runtime_device_id = ""
            linked.runtime_task_id = ""
            linked.runtime_activity_key = project_chat_message_key(linked.message_id)
        if execution.runtime_device_id and execution.runtime_task_id:
            rows = (
                db.query(ProjectChatMessage)
                .filter(
                    ProjectChatMessage.runtime_device_id == execution.runtime_device_id,
                    ProjectChatMessage.runtime_task_id
                    == execution_conversation_task_id(execution),
                    ProjectChatMessage.sender_type == "agent",
                    ProjectChatMessage.status == "streaming",
                    loop_datetime_is_unset(ProjectChatMessage.deleted_at),
                )
                .all()
            )
            for row in rows:
                if linked is not None and row.id == linked.id:
                    continue
                if (row.content or "").strip():
                    continue
                row.deleted_at = utcnow()
                row.runtime_activity_key = project_chat_message_key(
                    row.message_id, deleted=True
                )
        if execution.owns_automation_run:
            run = db.get(ProjectAutomationRun, execution.automation_run_id)
            if run is not None and run.status not in {
                "succeeded",
                "failed",
                "cancelled",
            }:
                run.status = STATUS_QUEUED
                run.version += 1
        return linked

    def _push_activity_after_commit(
        self, db: Session, activity: ProjectChatMessage | None
    ) -> None:
        """Broadcast a committed projection without weakening its durability."""

        if activity is None:
            return
        message_id = activity.message_id
        try:
            activities = [activity, *self._linked_subagent_activities(db, activity)]
            from app.services.project_chat.service import project_chat_service

            payloads = []
            for projected in activities:
                db.refresh(projected)
                payloads.append(
                    project_chat_service.to_view(projected, db=db).model_dump(
                        by_alias=True
                    )
                )
            # ``refresh`` starts a read transaction. End it before publishing to
            # Redis so a slow transport cannot retain a SQL connection or locks.
            db.commit()
            for payload in payloads:
                self._push_activity(payload)
        except Exception:
            if db.in_transaction():
                db.rollback()
            logger.exception(
                "[LoopItemExecution] Committed activity push failed message=%s",
                message_id,
            )

    def push_linked_activity_after_commit(
        self, db: Session, *, execution: LoopItemExecution
    ) -> None:
        """Push the already-committed activity projection for an execution."""

        self._push_activity_after_commit(db, self._linked_activity(db, execution))

    @staticmethod
    def _automation_run_and_rule(
        db: Session, execution: LoopItemExecution
    ) -> tuple[Any | None, Any | None]:
        if not execution.automation_run_id:
            return None, None
        from app.models.delivery import ProjectAutomationRule, ProjectAutomationRun

        run = db.get(ProjectAutomationRun, execution.automation_run_id)
        parent_id = getattr(run, "parent_id", None)
        rule = db.get(ProjectAutomationRule, parent_id) if parent_id else None
        return run, rule

    @staticmethod
    def _automation_rule_id(db: Session, execution: LoopItemExecution) -> str:
        _, rule = LoopItemExecutionService._automation_run_and_rule(db, execution)
        return str(getattr(rule, "id", "") or "")

    @staticmethod
    def _automation_activity_message_id(
        db: Session, execution: LoopItemExecution
    ) -> str:
        run, _ = LoopItemExecutionService._automation_run_and_rule(db, execution)
        metadata = getattr(run, "metadata_json", None)
        if not isinstance(metadata, dict):
            return ""
        value = metadata.get("activity_message_id")
        return value if isinstance(value, str) else ""

    @staticmethod
    def _linked_activity(
        db: Session, execution: LoopItemExecution
    ) -> ProjectChatMessage | None:
        trigger_id = execution.runtime_origin_context.get("comment_trigger_message_id")
        if trigger_id:
            return (
                db.query(ProjectChatMessage)
                .filter(
                    ProjectChatMessage.project_id == execution.cloud_project_id,
                    ProjectChatMessage.task_id == execution.loop_item_id,
                    ProjectChatMessage.trigger_message_id == trigger_id,
                    ProjectChatMessage.sender_type == "agent",
                    loop_datetime_is_unset(ProjectChatMessage.deleted_at),
                )
                .first()
            )
        activity_message_id = LoopItemExecutionService._automation_activity_message_id(
            db, execution
        )
        if activity_message_id:
            row = (
                db.query(ProjectChatMessage)
                .filter(
                    ProjectChatMessage.message_id == activity_message_id,
                    ProjectChatMessage.project_id == execution.cloud_project_id,
                    loop_datetime_is_unset(ProjectChatMessage.deleted_at),
                )
                .first()
            )
            row_metadata = (
                row.metadata_json
                if row is not None and isinstance(row.metadata_json, dict)
                else {}
            )
            if row is not None and row_metadata.get("execution_id") == execution.id:
                return row
        if not execution.runtime_device_id or not execution.runtime_task_id:
            runtime_row = None
        else:
            runtime_rows = (
                db.query(ProjectChatMessage)
                .filter(
                    ProjectChatMessage.runtime_device_id == execution.runtime_device_id,
                    ProjectChatMessage.runtime_task_id
                    == execution_conversation_task_id(execution),
                    ProjectChatMessage.sender_type == "agent",
                    loop_datetime_is_unset(ProjectChatMessage.deleted_at),
                )
                .order_by(ProjectChatMessage.id.desc())
                .all()
            )
            runtime_row = next(
                (
                    row
                    for row in runtime_rows
                    if not LoopItemExecutionService._is_subagent_activity(row)
                ),
                None,
            )
        if runtime_row is not None:
            return runtime_row
        candidates = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.project_id == execution.cloud_project_id,
                ProjectChatMessage.task_id == execution.loop_item_id,
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .order_by(ProjectChatMessage.id.desc())
            .limit(20)
            .all()
        )
        for candidate in candidates:
            metadata = candidate.metadata_json
            if (
                isinstance(metadata, dict)
                and metadata.get("execution_id") == execution.id
            ):
                return candidate
        return None

    @staticmethod
    def _bind_activity_runtime_turn(
        db: Session,
        execution: LoopItemExecution,
        payload: dict,
    ) -> None:
        """Bind the current Runtime turn so later snapshots match exactly."""

        raw_turn_id = payload.get("subtaskId") or payload.get("subtask_id")
        if not isinstance(raw_turn_id, str):
            return
        turn_id = raw_turn_id.strip()
        if not turn_id:
            return
        activity = LoopItemExecutionService._linked_activity(db, execution)
        if activity is None or activity.status not in {"pending", "streaming"}:
            return
        metadata = dict(activity.metadata_json or {})
        if metadata.get("runtime_turn_id") == turn_id:
            return
        metadata["runtime_turn_id"] = turn_id
        activity.metadata_json = metadata

    @staticmethod
    def _is_subagent_activity(activity: ProjectChatMessage) -> bool:
        metadata = (
            activity.metadata_json if isinstance(activity.metadata_json, dict) else {}
        )
        return metadata.get("kind") == "task_ai_subagent"

    @staticmethod
    def _linked_subagent_activities(
        db: Session, parent: ProjectChatMessage
    ) -> list[ProjectChatMessage]:
        candidates = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.project_id == parent.project_id,
                ProjectChatMessage.task_id == parent.task_id,
                ProjectChatMessage.trigger_message_id == parent.message_id,
                ProjectChatMessage.sender_type == "agent",
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .order_by(ProjectChatMessage.id.asc())
            .all()
        )
        return [
            candidate
            for candidate in candidates
            if LoopItemExecutionService._is_subagent_activity(candidate)
        ]

    @staticmethod
    def _push_activity(payload: dict[str, Any]) -> None:
        from app.services.project_chat.push import push_project_chat_message

        push_project_chat_message(payload)

    @staticmethod
    def _set_automation_run_status(
        db: Session,
        execution: LoopItemExecution,
        status_value: str,
        *,
        commit: bool = False,
    ) -> None:
        if not execution.owns_automation_run:
            return
        from app.models.delivery import ProjectAutomationRun

        run = db.get(ProjectAutomationRun, execution.automation_run_id)
        if run is None or run.status in {"succeeded", "failed", "cancelled"}:
            return
        run.status = status_value
        run.version += 1
        if commit:
            db.commit()

    @staticmethod
    def _execution_note(note: str) -> str:
        """Fit runtime summaries into the persisted execution note column."""

        return note[:500]

    @staticmethod
    def _error_text(error: Any) -> str:
        """Normalize a runtime error value to a readable one-line string."""

        if isinstance(error, str):
            return error
        if isinstance(error, dict):
            for key in ("message", "error", "detail"):
                message = error.get(key)
                if isinstance(message, str) and message:
                    return message
            try:
                return json.dumps(error, ensure_ascii=False)[:2000]
            except (TypeError, ValueError):
                pass
        return str(error)

    @staticmethod
    def _lock_runtime_event_execution(
        db: Session,
        *,
        execution_id: int,
        event_seq: int | None,
    ) -> LoopItemExecution | None:
        """Serialize Runtime observations with lease and cancellation writes.

        Refresh the execution under its lock so an acknowledgement cannot make
        an observed event fail a stale version check. Writers lock Issue before
        execution and activity so replies and cancellation cannot invert this order.
        """

        from app.services.loop_items.locking import lock_execution_issue

        lock_execution_issue(db, execution_id)
        execution = (
            db.query(LoopItemExecution)
            .filter(LoopItemExecution.id == execution_id)
            .populate_existing()
            .with_for_update()
            .one_or_none()
        )
        if execution is None or execution.status in TERMINAL_STATUSES:
            return None
        if event_seq is not None and event_seq <= execution.last_event_seq:
            return None
        return execution

    def handle_runtime_event(
        self,
        db: Session,
        *,
        device_id: str,
        runtime_task_id: str,
        event_name: str,
        payload: dict,
        owner_user_id: int | None = None,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
        allow_unsequenced_terminal: bool = False,
    ) -> Optional[LoopItemExecution]:
        """Accept one ordered Runtime observation for the matching attempt."""

        from app.services.runtime_event_context import (
            runtime_event_is_private_discussion,
        )

        if runtime_event_is_private_discussion(payload):
            return None

        # Thread metadata, Goal and lifecycle notifications can retain the
        # previous request's turn identity while a continuation starts. Per-turn
        # response events establish the execution binding and renew its lease.
        if (
            event_name.startswith(("runtime.goal.", "thread/"))
            or event_name == "runtime.turn.updated"
        ):
            return None

        row = self.execution_for_runtime(
            db,
            runtime_device_id=device_id,
            runtime_task_id=runtime_task_id,
            owner_user_id=owner_user_id,
        )
        if row is None:
            return None
        terminal = self._terminal_status(event_name, payload)
        raw_event_seq = payload.get("eventSeq", payload.get("event_seq"))
        if isinstance(raw_event_seq, bool):
            raw_event_seq = None
        try:
            parsed_event_seq = int(raw_event_seq)
        except (TypeError, ValueError):
            parsed_event_seq = 0
        event_seq = parsed_event_seq if parsed_event_seq > 0 else None
        if event_seq is None and not (
            allow_unsequenced_terminal and terminal is not None
        ):
            logger.warning(
                "[LoopItemExecution] Rejected Runtime event without sequence "
                "execution=%s task=%s event=%s",
                row.id,
                runtime_task_id,
                event_name,
            )
            return None
        if event_seq is not None and event_seq <= row.last_event_seq:
            logger.info(
                "[LoopItemExecution] Ignored duplicate or reordered Runtime event "
                "execution=%s current_seq=%s incoming_seq=%s event=%s",
                row.id,
                row.last_event_seq,
                event_seq,
                event_name,
            )
            return None
        if row.status in TERMINAL_STATUSES:
            logger.info(
                "[LoopItemExecution] Ignored Runtime event after terminal truth "
                "execution=%s status=%s incoming_seq=%s event=%s",
                row.id,
                row.status,
                event_seq,
                event_name,
            )
            return None
        now = utcnow()
        row = self._lock_runtime_event_execution(
            db,
            execution_id=row.id,
            event_seq=event_seq,
        )
        if row is None:
            return None
        if terminal is not None:
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
        if terminal == STATUS_COMPLETED:
            data = payload.get("data")
            data = data if isinstance(data, dict) else {}
            from app.services.project_chat.service import ProjectChatService

            return self.complete(
                db,
                execution_id=row.id,
                content=ProjectChatService._project_chat_final_text(data, payload),
                observed_at=now,
                event_seq=event_seq,
            )
        if terminal in {STATUS_FAILED, STATUS_CANCELLED}:
            data = payload.get("data")
            data = data if isinstance(data, dict) else {}
            error_value = payload.get("error") or data.get("error")
            if row.status == STATUS_CANCEL_REQUESTED:
                error_text = (
                    self._error_text(error_value) if error_value is not None else None
                )
                result = self._transition_terminal(
                    db,
                    execution_id=row.id,
                    terminal_status=STATUS_CANCELLED,
                    note=error_text,
                    content=error_text or "AI execution was cancelled.",
                    error=error_text,
                    expected_status=STATUS_CANCEL_REQUESTED,
                    expected_version=row.version,
                    observed_state=OBSERVED_CANCELLED,
                    observed_at=now,
                    event_seq=event_seq,
                    termination_reason="runtime_cancelled",
                )
                return result
            if terminal == STATUS_CANCELLED:
                error_text = (
                    self._error_text(error_value) if error_value is not None else None
                )
                result = self._transition_terminal(
                    db,
                    execution_id=row.id,
                    terminal_status=STATUS_CANCELLED,
                    note=error_text,
                    content=error_text or "AI execution was cancelled.",
                    error=error_text,
                    expected_status=row.status,
                    expected_version=row.version,
                    observed_state=OBSERVED_CANCELLED,
                    observed_at=now,
                    event_seq=event_seq,
                    termination_reason="runtime_cancelled",
                )
                return result
            error_value = error_value or "Runtime task ended with failed"
            return self.fail(
                db,
                execution_id=row.id,
                error=self._error_text(error_value),
                requeue=True,
                expected_status=row.status,
                expected_version=row.version,
                observed_at=now,
                event_seq=event_seq,
                termination_reason="runtime_failed",
            )
        next_status = (
            STATUS_CANCEL_REQUESTED
            if row.status == STATUS_CANCEL_REQUESTED
            else STATUS_RUNNING
        )
        was_running = row.status == STATUS_RUNNING
        status_changed = row.status != next_status
        started_at = (
            row.started_at if not loop_datetime_value_is_unset(row.started_at) else now
        )
        updated = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.id == row.id,
                LoopItemExecution.version == row.version,
                LoopItemExecution.status.in_(CAPACITY_STATUSES),
                LoopItemExecution.last_event_seq < event_seq,
            )
            .update(
                {
                    "status": next_status,
                    "observed_state": OBSERVED_RUNNING,
                    "sync_state": SYNC_IN_SYNC,
                    "error_message": "",
                    "termination_reason": "",
                    "observed_at": now,
                    "started_at": started_at,
                    "heartbeat_at": now,
                    "lease_expires_at": now + timedelta(seconds=lease_seconds),
                    "last_event_seq": event_seq,
                    "version": LoopItemExecution.version + 1,
                },
                synchronize_session=False,
            )
        )
        if updated != 1:
            db.rollback()
            return None
        db.expire_all()
        row = db.get(LoopItemExecution, row.id)
        if row is None:
            db.rollback()
            return None
        self._set_automation_run_status(db, row, "running")
        task = db.get(LoopItem, row.loop_item_id)
        task_projection_is_stale = task is not None and task.status not in {
            "in_progress",
            "in_review",
            "completed",
        }
        if not was_running or task_projection_is_stale:
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
        # Any accepted observation identifies the current turn, even when the
        # created event lost a concurrent lease update or arrived out of order.
        self._bind_activity_runtime_turn(db, row, payload)
        from app.services.project_chat.execution_snapshot import (
            runtime_event_client_message_id,
        )
        from app.services.project_chat.human_requests import settle_execution_reply

        settle_execution_reply(
            db, row, observed_message_id=runtime_event_client_message_id(payload)
        )
        from app.services.project_chat.service import project_chat_service

        project_chat_service._commit(db)
        db.refresh(row)
        return row

    def resolve_task_context(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        user_id: int,
    ) -> Optional[TaskContext]:
        """Resolve live task data for a run from the provider or local store."""

        from app.services.loop_items.external_provider import (
            external_loop_item_provider,
        )

        project = db.get(CloudProject, execution.cloud_project_id)
        if project is not None and project.task_provider in {"github", "gitlab"}:
            view = external_loop_item_provider.task_view(
                db, execution.loop_item_id, execution.assigner_user_id or user_id
            )
            return TaskContext(**view)
        item = db.get(LoopItem, execution.loop_item_id)
        if item is None:
            return None
        return TaskContext(
            id=item.id,
            cloud_project_id=str(item.cloud_project_id or ""),
            title=item.title or item.name or "",
            description=item.description or "",
            status=item.status,
            priority=item.priority,
            parent_id=item.parent_id or None,
            tags=item.tags,
            assignee_user_id=item.assignee_user_id or None,
            assignee_agent_id=item.assignee_agent_id or None,
            created_by_user_id=item.created_by_user_id or None,
        )

    def build_runtime_payload(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
    ) -> dict[str, Any]:
        """Build the payload exposed to the selected legacy transport."""

        return self._build_runtime_payload(
            db,
            execution=execution,
            execution_target_id=None,
        )

    @execution_resource_scope()
    def build_executor_runtime_payload(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        execution_target_id: str,
        executor_device_id: str,
    ) -> dict[str, Any]:
        """Materialize a complete payload for an Executor-owned pull."""

        return self._build_runtime_payload(
            db,
            execution=execution,
            execution_target_id=execution_target_id,
            executor_device_id=executor_device_id,
        )

    def _build_runtime_payload(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        execution_target_id: Optional[str],
        executor_device_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Build either an App intent or a materialized Executor payload."""

        if execution.uses_runner_routing:
            from app.services.runner_routing import eligible_runner

            device = resolved_environment(db, execution)
            if device is None or not eligible_runner(db, execution, device):
                raise WeworkRuntimeConfigurationError(
                    "RUNNER_CONFIGURATION_CONFLICT: runner authorization or model "
                    "support changed before execution could start"
                )

        if execution.executor_type == "collaboration_group_dispatch":
            dispatch_request = execution.execution_intent.get("dispatch_request")
            if (
                not isinstance(dispatch_request, dict)
                or dispatch_request.get("kind") != "collaboration_group"
            ):
                raise WeworkRuntimeConfigurationError(
                    "Collaboration group dispatch request is unavailable"
                )
            if not execution_target_id or not executor_device_id:
                raise WeworkRuntimeConfigurationError(
                    "Collaboration group dispatch requires a claimed Executor"
                )
            if execution.execution_device_id and not _same_runtime_device(
                db,
                owner_user_id=execution.executor_owner_user_id,
                left_device_id=execution.execution_device_id,
                right_device_id=execution_target_id,
            ):
                raise WeworkExecutionProfileError(
                    "Collaboration dispatch target does not match the claimed queue"
                )
            profile, origin_context = self._runtime_profile_and_context(
                db,
                execution=execution,
            )
            task = self.resolve_task_context(
                db,
                execution=execution,
                user_id=execution.executor_owner_user_id,
            )
            if task is None:
                raise WeworkRuntimeConfigurationError(
                    f"Execution task '{execution.loop_item_id}' is unavailable"
                )
            request = profile.build_runtime_request(
                db,
                execution_id=execution.id,
                runtime_task_id=(
                    execution.runtime_task_id or runtime_task_id_for(execution.id)
                ),
                task=task,
                cloud_project_id=execution.cloud_project_id,
                origin_context=origin_context,
                execution_device_id=executor_device_id,
            )
            from app.services.runtime_work_service import compile_runtime_task_create

            request = bind_comment_user_identity(request, execution)
            manager_request = compile_runtime_task_create(
                db=db,
                user_id=execution.executor_owner_user_id,
                request=request,
                **execution_actor_options(execution),
                **project_model_options(db, execution, request),
            ).payload
            version = origin_context.get("dispatch_protocol_version", 1)
            member_runtime_profiles = (
                []
                if version == 2
                else self._collaboration_member_runtime_profiles(
                    db,
                    execution=execution,
                    task=task,
                    origin_context=origin_context,
                    executor_device_id=executor_device_id,
                )
            )
            return {
                "dispatchProtocolVersion": version,
                "dispatchKind": "collaboration_group",
                "dispatchTaskId": execution.runtime_task_id,
                "managerRuntimeRequest": manager_request,
                "memberRuntimeProfiles": member_runtime_profiles,
            }

        try:
            request = (
                RuntimeTaskCreateRequest.model_validate(execution.runtime_request)
                if execution.runtime_request
                else self._persist_runtime_request_intent(
                    db,
                    execution=execution,
                )
            )
            request = bind_comment_user_identity(request, execution)
            if execution_target_id:
                if not _same_runtime_device(
                    db,
                    owner_user_id=execution.executor_owner_user_id,
                    left_device_id=request.device_id,
                    right_device_id=execution_target_id,
                ):
                    raise WeworkExecutionProfileError(
                        "Execution request target does not match the claimed queue"
                    )
                workspace_source_task = request.workspace_source_task
                if workspace_source_task is not None and not _same_runtime_device(
                    db,
                    owner_user_id=execution.executor_owner_user_id,
                    left_device_id=workspace_source_task.device_id,
                    right_device_id=execution_target_id,
                ):
                    raise WeworkExecutionProfileError(
                        "Inherited workflow workspace belongs to a different "
                        "execution target"
                    )
                if not executor_device_id:
                    raise WeworkExecutionProfileError(
                        "Executor device identity is required"
                    )
                request = request.model_copy(
                    update={"device_id": executor_device_id},
                )
            elif execution.execution_environment == "local":
                return request.model_dump(by_alias=True, exclude_none=True)
            from app.services.runtime_work_service import compile_runtime_task_create

            compiled = compile_runtime_task_create(
                db=db,
                user_id=execution.executor_owner_user_id,
                request=request,
                **execution_actor_options(execution),
                **project_model_options(db, execution, request),
            )
            execution_request = compiled.payload.get("executionRequest")
            model_config = (
                execution_request.get("model_config")
                if isinstance(execution_request, dict)
                else None
            )
            logger.info(
                "[RuntimeV2] Compiled execution payload: execution_id=%s task_id=%s "
                "target_device_id=%s selected_model=%s selected_model_type=%s "
                "upstream_model=%s upstream_protocol=%s upstream_endpoint=%s "
                "upstream_auth_present=%s upstream_default_headers=%s",
                execution.id,
                request.local_task_id,
                compiled.target.device_id,
                compiled.payload.get("modelId"),
                compiled.payload.get("modelType"),
                (
                    model_config.get("model_id") or model_config.get("model")
                    if isinstance(model_config, dict)
                    else None
                ),
                (
                    model_config.get("protocol") or model_config.get("api_format")
                    if isinstance(model_config, dict)
                    else None
                ),
                (
                    _safe_model_endpoint(
                        model_config.get("request_url")
                        or model_config.get("responses_url")
                        or model_config.get("base_url")
                    )
                    if isinstance(model_config, dict)
                    else ""
                ),
                (
                    bool(
                        model_config.get("api_key")
                        or model_config.get("apiKey")
                        or model_config.get("auth_token")
                    )
                    if isinstance(model_config, dict)
                    else False
                ),
                (
                    len(model_config.get("default_headers") or {})
                    if isinstance(model_config, dict)
                    and isinstance(model_config.get("default_headers"), dict)
                    else 0
                ),
            )
            if execution.runtime_origin_context.get("comment_continue_task_id"):
                compiled.payload["executionRequest"]["new_session"] = False
                compiled.payload.update(
                    {
                        "runtimeAction": "send",
                        "queueIfBusy": True,
                    }
                )
                if execution.runtime_origin_context.get("dispatch_role") == "manager":
                    compiled.payload["runtimeHandle"] = (
                        self._collaboration_manager_reply_handle(
                            db,
                            execution=execution,
                            executor_device_id=executor_device_id,
                        )
                    )
            return compiled.payload
        except HTTPException as exc:
            raise WeworkRuntimeConfigurationError(str(exc.detail)) from exc
        except WeworkExecutionProfileError as exc:
            raise WeworkRuntimeConfigurationError(str(exc)) from exc
        except Exception as exc:
            model_label = str(execution.runtime_selection.get("model") or "")
            model_label = model_label or "the selected runtime default"
            logger.exception(
                "[RuntimeV2] Execution payload build failed: execution_id=%s model=%s",
                execution.id,
                model_label,
            )
            raise WeworkRuntimeConfigurationError(
                f"Execution model '{model_label}' is unavailable"
            ) from exc

    def _collaboration_manager_reply_handle(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        executor_device_id: str | None,
    ) -> dict[str, Any]:
        """Rebuild transient group profiles for the existing manager session."""
        from app.services.collaboration_group_execution import (
            collaboration_group_snapshot_for_dispatch,
        )

        context = execution.runtime_origin_context
        dispatch = db.get(
            LoopItemExecution, context.get("collaboration_dispatch_execution_id")
        )
        item = db.get(LoopItem, execution.loop_item_id)
        if (
            dispatch is None
            or dispatch.executor_type != "collaboration_group_dispatch"
            or dispatch.loop_item_id != execution.loop_item_id
            or dispatch.cloud_project_id != execution.cloud_project_id
            or dispatch.runtime_origin_context.get("dispatch_id")
            != context.get("dispatch_id")
            or item is None
            or not executor_device_id
        ):
            raise WeworkRuntimeConfigurationError(
                "The collaboration manager dispatch is unavailable"
            )
        collaboration_group_snapshot_for_dispatch(item=item, execution=dispatch)
        task = self.resolve_task_context(
            db, execution=execution, user_id=execution.assigner_user_id
        )
        if task is None:
            raise WeworkRuntimeConfigurationError(
                "The collaboration Issue is unavailable"
            )
        return {
            "collaborationDispatchTaskId": dispatch.runtime_task_id,
            "collaborationManagerContext": context.get("execution_prompt"),
            # Protocol v2 admits members on the server, just like the initial
            # dispatch. Their credentials never belong on the manager device.
            "collaborationMemberRuntimeProfiles": (
                []
                if dispatch.runtime_origin_context.get("dispatch_protocol_version") == 2
                else self._collaboration_member_runtime_profiles(
                    db,
                    execution=execution,
                    task=task,
                    origin_context=context,
                    executor_device_id=executor_device_id,
                )
            ),
        }

    def _collaboration_member_runtime_profiles(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
        task: TaskContext,
        origin_context: dict[str, Any],
        executor_device_id: str,
    ) -> list[dict[str, Any]]:
        """Compile immutable member profiles in the root Executor handoff."""

        from app.services.project_chat.service import bot_config
        from app.services.runtime_work_service import compile_runtime_task_create

        group = origin_context.get("collaboration_group")
        if not isinstance(group, dict):
            raise WeworkRuntimeConfigurationError(
                "Collaboration group snapshot is unavailable"
            )
        references = [
            value
            for value in [
                group.get("leader"),
                *(
                    group.get("members")
                    if isinstance(group.get("members"), list)
                    else []
                ),
            ]
            if isinstance(value, dict) and value.get("kind") == "agent"
        ]
        agents = (
            db.query(ProjectChatAgent)
            .filter(
                ProjectChatAgent.cloud_project_id == execution.cloud_project_id,
                ProjectChatAgent.status == "active",
            )
            .all()
        )
        routes = execution.runtime_selection.get("group_runner_requirements") or {}
        offers = dict(
            zip(
                routes,
                checked_offers(db, execution.cloud_project_id, list(routes.items())),
                strict=True,
            )
        )
        runner = (
            resolved_environment(db, execution)
            if execution.uses_runner_routing
            else None
        )
        by_id = {}
        for candidate in agents:
            by_id.setdefault(str(candidate.id), candidate)
            if team_id := bot_config(candidate).get("wegent_team_id"):
                by_id.setdefault(str(team_id), candidate)
        reference_ids = {str(ref.get("id") or "") for ref in references}
        profiles: list[dict[str, Any]] = []
        compiled_agent_ids: set[str] = set()
        for reference in references:
            member_id = str(reference.get("id") or "")
            agent = by_id.get(member_id)
            if agent is None:
                raise WeworkRuntimeConfigurationError(
                    f"Collaboration group agent '{member_id}' is unavailable"
                )
            if agent.id in compiled_agent_ids:
                continue
            compiled_agent_ids.add(agent.id)
            aliases = sorted(
                {str(agent.id)}
                | (
                    {str(bot_config(agent).get("wegent_team_id") or "")}
                    & reference_ids - {""}
                )
            )
            profile = replace(
                WeworkExecutionProfile.for_project_robot(
                    agent,
                    db=db,
                    cloud_project_id=execution.cloud_project_id,
                ),
                execution_prompt="Collaboration member task",
            )
            if execution.uses_runner_routing:
                from app.services.project_runner_grants import profile_for_runner

                requirements = execution.runtime_selection.get(
                    "group_runner_requirements", {}
                ).get(agent.id)
                if requirements is None:
                    raise WeworkRuntimeConfigurationError(
                        "Configure every group member's environment and model policies"
                    )
                profile = profile_for_runner(
                    db,
                    profile,
                    execution,
                    requirements,
                    agent_id=agent.id,
                    authorized=offers.get(agent.id),
                    runner=runner,
                )
            template_task_id = (
                f"{execution.runtime_task_id or runtime_task_id_for(execution.id)}"
                f"-member-profile-{agent.id}"
            )
            member_origin = {
                **origin_context,
                "dispatch_role": "member",
                "workflow_task_title": "Collaboration member task",
                "system_prompt": profile.system_prompt,
            }
            request = profile.build_runtime_request(
                db,
                execution_id=execution.id,
                runtime_task_id=template_task_id,
                task=task,
                cloud_project_id=execution.cloud_project_id,
                origin_context=member_origin,
                execution_device_id=executor_device_id,
            )
            payload = compile_runtime_task_create(
                db=db,
                user_id=(
                    execution.executor_owner_user_id
                    if execution.uses_runner_routing
                    else int(
                        agent.created_by_user_id or execution.executor_owner_user_id
                    )
                ),
                request=request,
                **execution_actor_options(execution),
                **project_model_options(
                    db,
                    execution,
                    request,
                    member_id=agent.id,
                    authorized=offers.get(agent.id),
                ),
            ).payload
            self._detach_collaboration_member_payload(payload)
            profiles.append(
                {
                    "memberIds": aliases,
                    "agentId": agent.id,
                    "agentName": agent.title or agent.name or "AI",
                    "runtimePayload": payload,
                }
            )
        return profiles

    @staticmethod
    def _detach_collaboration_member_payload(payload: dict[str, Any]) -> None:
        """Remove the root execution identity from a reusable member profile."""

        origin = payload.get("origin")
        if isinstance(origin, dict):
            origin.pop("executionId", None)
            origin.pop("execution_id", None)
        execution_request = payload.get("executionRequest")
        if not isinstance(execution_request, dict):
            return
        extra = execution_request.get("extra")
        if not isinstance(extra, dict):
            return
        request_origin = extra.get("origin")
        if isinstance(request_origin, dict):
            request_origin.pop("executionId", None)
            request_origin.pop("execution_id", None)

    def _runtime_profile_and_context(
        self,
        db: Session,
        *,
        execution: LoopItemExecution,
    ) -> tuple[WeworkExecutionProfile, dict[str, Any]]:
        """Resolve live executor configuration from its canonical record."""

        run, rule = self._automation_run_and_rule(db, execution)
        if execution.executor_type == "collaboration_group_dispatch":
            origin_context = self._selection_context(
                execution,
                dict(execution.runtime_origin_context),
            )
            manager_agent_id = str(origin_context.get("manager_agent_id") or "")
            manager = db.get(ProjectChatAgent, manager_agent_id)
            if (
                manager is None
                or manager.status != "active"
                or str(manager.cloud_project_id) != str(execution.cloud_project_id)
            ):
                raise WeworkRuntimeConfigurationError(
                    "Collaboration group manager is unavailable"
                )
            profile = WeworkExecutionProfile.for_project_robot(
                manager,
                db=db,
                cloud_project_id=execution.cloud_project_id,
                model_override=str(origin_context.get("model") or ""),
                model_type_override=origin_context.get("model_type"),
                model_options_override=origin_context.get("model_options"),
                workspace_binding_override=origin_context.get("workspace_binding"),
            )
            if execution.uses_runner_routing:
                from app.services.project_runner_grants import profile_for_runner

                profile = profile_for_runner(db, profile, execution)
            assigned_prompt = origin_context.get("execution_prompt")
            if isinstance(assigned_prompt, str) and assigned_prompt.strip():
                profile = replace(profile, execution_prompt=assigned_prompt)
            return profile, origin_context

        if execution.executor_type == "project_robot":
            if not execution.agent_id:
                raise WeworkRuntimeConfigurationError(
                    "Project robot execution has no robot"
                )
            agent = db.get(ProjectChatAgent, execution.agent_id)
            if (
                agent is None
                or agent.status != "active"
                or str(agent.cloud_project_id) != str(execution.cloud_project_id)
            ):
                raise WeworkRuntimeConfigurationError(
                    f"Project robot '{execution.agent_id}' is unavailable"
                )
            runtime_profile = self._execution_runtime_profile(db, execution)
            owner_user_id = int(
                runtime_profile.user_id
                if runtime_profile is not None
                else agent.created_by_user_id or 0
            )
            if (
                not execution.uses_runner_routing
                and owner_user_id != execution.executor_owner_user_id
            ):
                raise WeworkRuntimeConfigurationError(
                    "Selected Runtime owner no longer matches the queued execution"
                )
            if run is not None and rule is not None:
                # Restore automation provenance while the persisted assignment
                # intent supplies the execution prompt and runtime selection.
                origin_context = self._automation_runtime_context(run, rule)
            else:
                origin_context = dict(execution.runtime_origin_context)
                if not origin_context:
                    origin_context, _ = self._task_automation_context(
                        db, execution.loop_item_id
                    )
            origin_context = self._selection_context(execution, origin_context)
            profile = WeworkExecutionProfile.for_project_robot(
                agent,
                db=db,
                runtime_profile=runtime_profile,
                cloud_project_id=execution.cloud_project_id,
                model_override=str(origin_context.get("model") or ""),
                model_type_override=origin_context.get("model_type"),
                model_options_override=origin_context.get("model_options"),
                workspace_binding_override=origin_context.get("workspace_binding"),
            )
            if execution.uses_runner_routing:
                from app.services.project_runner_grants import profile_for_runner

                profile = profile_for_runner(db, profile, execution)
            assigned_prompt = origin_context.get("execution_prompt")
            if isinstance(assigned_prompt, str) and assigned_prompt.strip():
                profile = replace(profile, execution_prompt=assigned_prompt)
            return profile, origin_context

        if execution.executor_type == "generic_robot":
            if run is None:
                raise WeworkRuntimeConfigurationError(
                    "Generic workflow execution has no automation run"
                )
            runtime_profile = self._execution_runtime_profile(db, execution)
            if runtime_profile is not None and (
                int(runtime_profile.user_id or 0) != execution.executor_owner_user_id
            ):
                raise WeworkRuntimeConfigurationError(
                    "Selected Runtime owner no longer matches the queued execution"
                )
            binding = (
                db.query(CloudProjectLocalBinding)
                .filter(
                    CloudProjectLocalBinding.cloud_project_id
                    == execution.cloud_project_id,
                    CloudProjectLocalBinding.user_id
                    == execution.executor_owner_user_id,
                    CloudProjectLocalBinding.device_id == execution.execution_device_id,
                    CloudProjectLocalBinding.status == "active",
                    loop_datetime_is_unset(CloudProjectLocalBinding.deleted_at),
                )
                .order_by(CloudProjectLocalBinding.updated_at.desc())
                .first()
            )
            run_metadata = (
                run.metadata_json if isinstance(run.metadata_json, dict) else {}
            )
            origin_context = self._selection_context(
                execution,
                self._automation_runtime_context(run, rule),
            )
            return (
                WeworkExecutionProfile.for_generic_robot(
                    runtime_profile=runtime_profile,
                    owner_user_id=execution.executor_owner_user_id,
                    display_name=(
                        rule.title
                        if rule is not None and rule.title
                        else str(run_metadata.get("workflow_node_name") or "AI")
                    ),
                    execution_prompt=(
                        rule.description
                        if rule is not None and rule.description
                        else str(run_metadata.get("instruction_override") or "")
                    ),
                    model_override=str(origin_context.get("model") or ""),
                    model_type_override=origin_context.get("model_type"),
                    model_options_override=origin_context.get("model_options"),
                    local_project_id=(
                        int(binding.local_project_id or 0) if binding else 0
                    ),
                    workspace_binding_override=origin_context.get("workspace_binding"),
                ),
                origin_context,
            )

        raise WeworkRuntimeConfigurationError(
            f"Unknown Wework executor type '{execution.executor_type}'"
        )

    @staticmethod
    def _selection_context(
        execution: LoopItemExecution,
        context: dict[str, Any],
    ) -> dict[str, Any]:
        """Overlay the persisted selection on origin metadata exactly once."""

        selection = execution.runtime_selection
        merged = dict(execution.runtime_origin_context or context)
        for key in ("model", "model_type", "model_options"):
            if key in selection:
                merged[key] = selection[key]
        return merged

    @staticmethod
    def _execution_runtime_profile(
        db: Session, execution: LoopItemExecution
    ) -> RuntimeProfile | None:
        profile_id = execution.runtime_selection.get("runtime_profile_id")
        if not isinstance(profile_id, str) or not profile_id:
            return None
        profile = db.get(RuntimeProfile, profile_id)
        if profile is None or profile.status != "active":
            raise WeworkRuntimeConfigurationError(
                "Selected Runtime profile is unavailable"
            )
        return profile

    @staticmethod
    def _automation_runtime_context(run: Any, rule: Any) -> dict[str, Any]:
        run_metadata = getattr(run, "metadata_json", None)
        run_metadata = run_metadata if isinstance(run_metadata, dict) else {}
        workflow_config = run_metadata.get("workflow_execution_config")
        workflow_config = workflow_config if isinstance(workflow_config, dict) else {}
        workspace_binding = workflow_config.get("workspaceBinding")
        if not isinstance(workspace_binding, dict):
            workspace_binding = workflow_config.get("workspace_binding")
        context = {
            "rule_id": str(getattr(rule, "id", "") or ""),
            "run_id": str(getattr(run, "id", "") or ""),
            "trigger": run_metadata.get("trigger") or getattr(run, "source", None),
            "scheduled_for": run_metadata.get("scheduled_for"),
            "event": run_metadata.get("event") or {},
            "workflow_stage_input": run_metadata.get("workflow_stage_input"),
            "model": workflow_config.get("model"),
            "model_type": (
                workflow_config.get("modelType") or workflow_config.get("model_type")
            ),
            "model_options": (
                workflow_config.get("modelOptions")
                or workflow_config.get("model_options")
                or {}
            ),
            "execution_device_id": (
                workflow_config.get("executionDeviceId")
                or workflow_config.get("execution_device_id")
            ),
            "workspace_binding": workspace_binding,
        }
        if workflow_config:
            from app.schemas.issue_workflow import WorkflowExecutionConfig

            config = WorkflowExecutionConfig.model_validate(workflow_config)
            context.update(config.runtime_request_options())
        return context

    @staticmethod
    def _terminal_status(event_name: str, payload: dict) -> Optional[str]:
        from app.services.project_chat.service import ProjectChatService

        data = payload.get("data")
        data = data if isinstance(data, dict) else {}
        return ProjectChatService._project_chat_terminal_status(
            event_name, payload, data
        )

    # ------------------------------------------------------------------
    # Queue queries and recovery
    # ------------------------------------------------------------------

    def list_queue(
        self,
        db: Session,
        *,
        project_id: str,
        viewer_user_id: int,
        loop_item_id: Optional[str] = None,
        agent_id: Optional[str] = None,
        assigner_user_id: Optional[int] = None,
        status_filter: Optional[str] = None,
        include_terminal: bool = False,
        limit: int = 200,
    ) -> tuple[list[dict], dict[int, LoopItemExecution]]:
        """Return queue rows without task display data.

        Display fields are filled by the caller (local task rows or the live
        external provider), so the execution table never duplicates tasks.
        """

        query = db.query(LoopItemExecution).filter(
            LoopItemExecution.cloud_project_id == project_id
        )
        if loop_item_id is not None:
            query = query.filter(LoopItemExecution.loop_item_id == loop_item_id)
        if agent_id:
            query = query.filter(LoopItemExecution.agent_id == agent_id)
        if assigner_user_id is not None:
            query = query.filter(LoopItemExecution.assigner_user_id == assigner_user_id)
        if status_filter:
            query = query.filter(LoopItemExecution.status == status_filter)
        elif not include_terminal:
            query = query.filter(LoopItemExecution.status.in_(ACTIVE_STATUSES))
        executions_by_id = {
            execution.id: execution
            for execution in query.order_by(
                LoopItemExecution.priority_weight.desc(),
                LoopItemExecution.queued_at.asc(),
                LoopItemExecution.id.asc(),
            )
            .limit(limit)
            .all()
        }
        limits = _agent_limits(
            db,
            {
                execution.agent_id
                for execution in executions_by_id.values()
                if execution.agent_id
            },
        )
        workspace_id = (
            workspace_id_for_project(db, project_id) if executions_by_id else None
        )
        items = [
            {
                "id": execution.id,
                "workspace_id": workspace_id,
                "loop_item_id": execution.loop_item_id,
                "cloud_project_id": execution.cloud_project_id,
                "task_title": None,
                "task_status": None,
                "task_priority": None,
                "executor_type": execution.executor_type,
                "executor_owner_user_id": execution.executor_owner_user_id,
                "agent_id": _optional_text(execution.agent_id),
                "team_id": execution.optional_team_id,
                "backend_task_id": execution.optional_backend_task_id,
                "automation_run_id": execution.automation_run_id,
                "assigner_user_id": execution.assigner_user_id,
                "execution_environment": execution.execution_environment,
                "execution_device_id": _optional_text(execution.execution_device_id),
                "runtime_instance_id": _optional_text(execution.runtime_instance_id),
                "status": execution.status,
                "display_state": execution_display_state(execution),
                "observed_state": execution.observed_state,
                "sync_state": execution.sync_state,
                "priority_weight": execution.priority_weight,
                "queued_at": _optional_datetime(execution.queued_at),
                "started_at": _optional_datetime(execution.started_at),
                "completed_at": _optional_datetime(execution.completed_at),
                "lease_expires_at": _optional_datetime(execution.lease_expires_at),
                "heartbeat_at": _optional_datetime(execution.heartbeat_at),
                "claimed_at": _optional_datetime(execution.claimed_at),
                "start_requested_at": _optional_datetime(execution.start_requested_at),
                "observed_at": _optional_datetime(execution.observed_at),
                "cancel_requested_at": _optional_datetime(
                    execution.cancel_requested_at
                ),
                "attempt_no": execution.attempt_no,
                "previous_execution_id": _optional_user_id(
                    execution.previous_execution_id
                ),
                "execution_scope": execution.execution_scope,
                "last_event_seq": execution.last_event_seq,
                "termination_reason": execution.termination_reason,
                "retry_attempt": execution.retry_attempt,
                "error_message": execution.error_message,
                "execution_note": execution.execution_note,
                "approval_status": _optional_text(execution.approval_status),
                "approved_by_user_id": _optional_user_id(execution.approved_by_user_id),
                "rejected_reason": _optional_text(execution.rejected_reason),
                "runtime_device_id": _optional_text(execution.runtime_device_id),
                "runtime_task_id": _optional_text(execution.runtime_task_id),
                "agent_max_concurrent_executions": limits.get(execution.agent_id, 1),
                "runtime_profile_id": execution.runtime_selection.get(
                    "runtime_profile_id"
                ),
                "runtime_source": execution.runtime_selection.get("runtime_source"),
                "can_select_runtime": (
                    execution.executor_owner_user_id == viewer_user_id
                    and not execution.uses_runner_routing
                    and execution.status in {"waiting_runtime", "queued"}
                ),
                "waiting_runtime_reason": (
                    execution.execution_note
                    if execution.status == "waiting_runtime"
                    else None
                ),
                "version": execution.version,
                "created_at": execution.created_at,
                "updated_at": execution.updated_at,
            }
            for execution in executions_by_id.values()
        ]
        agent_ids = {
            str(row["agent_id"]) for row in items if row["agent_id"] is not None
        }
        private_agent_owners = (
            {
                agent.id: agent.created_by_user_id
                for agent in db.query(ProjectChatAgent)
                .filter(ProjectChatAgent.id.in_(agent_ids))
                .all()
                if isinstance(agent.metadata_json, dict)
                and agent.metadata_json.get("visibility") == "private"
            }
            if agent_ids
            else {}
        )
        for row in items:
            if (
                row["agent_id"] not in private_agent_owners
                or row["executor_owner_user_id"] == viewer_user_id
                or private_agent_owners[row["agent_id"]] == viewer_user_id
            ):
                continue
            for key in (
                "backend_task_id",
                "execution_device_id",
                "runtime_device_id",
                "runtime_task_id",
                "runtime_instance_id",
                "runtime_profile_id",
                "runtime_source",
                "waiting_runtime_reason",
            ):
                row[key] = None
            for key in ("error_message", "execution_note", "termination_reason"):
                row[key] = ""
        return items, executions_by_id

    def active_for_item(
        self, db: Session, *, item_id: str
    ) -> Optional[LoopItemExecution]:
        """Return the newest active run for a task (used by task details)."""

        return (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.loop_item_id == item_id,
                LoopItemExecution.status.in_(ACTIVE_STATUSES),
            )
            .order_by(LoopItemExecution.id.desc())
            .first()
        )

    def latest_for_item(
        self, db: Session, *, item_id: str
    ) -> Optional[LoopItemExecution]:
        """Return the newest run for a task regardless of terminal state."""

        return (
            db.query(LoopItemExecution)
            .filter(LoopItemExecution.loop_item_id == item_id)
            .order_by(LoopItemExecution.id.desc())
            .first()
        )

    def recovery_scan(
        self,
        db: Session,
        *,
        now: Optional[datetime] = None,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
    ) -> tuple[int, int]:
        """Release provably unstarted claims and flag delivered starts stale.

        A lease is transport liveness, not process liveness. Once Start may
        have been delivered this scan must preserve the slot until a Runtime
        event, cancel ACK, or status query establishes the real outcome.
        """

        projection_repairs = self.reconcile_terminal_automation_projections(db)
        if projection_repairs:
            logger.warning(
                "[LoopItemExecutions] Repaired %s terminal automation projection(s)",
                projection_repairs,
            )
        current = now or utcnow()
        # A healthy run renews its lease on every runtime event, so a run is
        # stale shortly after its lease expires. Do not wait another full
        # lease period: a dead executor would otherwise block the device slot
        # for up to two lease periods (10 minutes) while new runs queue.
        stale_threshold = current - timedelta(seconds=min(lease_seconds, 60))
        from app.services.loop_item_executions.collaboration_failure import (
            expired_manager_failures,
        )

        for execution, activity in expired_manager_failures(db, before=stale_threshold):
            self.fail(
                db,
                execution_id=execution.id,
                error=activity.content or "Collaboration manager failed.",
                expected_status=execution.status,
                expected_version=execution.version,
            )
        stale_rows = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.status.in_(CAPACITY_STATUSES),
                ~loop_datetime_is_unset(LoopItemExecution.lease_expires_at),
                LoopItemExecution.lease_expires_at < stale_threshold,
                or_(
                    LoopItemExecution.sync_state != SYNC_STALE,
                    and_(
                        LoopItemExecution.status == STATUS_CLAIMED,
                        loop_datetime_is_unset(LoopItemExecution.start_requested_at),
                    ),
                ),
            )
            .all()
        )
        requeued = 0
        unknown = 0
        for row in stale_rows:
            logger.warning(
                "[LoopItemExecutions] Recovering stale run execution=%s task=%s "
                "status=%s lease_expires_at=%s",
                row.id,
                row.loop_item_id,
                row.status,
                row.lease_expires_at,
            )
            if row.status == STATUS_CLAIMED and loop_datetime_value_is_unset(
                row.start_requested_at
            ):
                self.fail(
                    db,
                    execution_id=row.id,
                    error="Claim lease expired before Runtime dispatch",
                    note="claim_lease_expired_before_start",
                    requeue_infra=True,
                )
                requeued += 1
            else:
                self.mark_dispatch_unknown(
                    db,
                    execution_id=row.id,
                    error="Runtime state must be reconciled after lease expiry",
                )
                unknown += 1
        return requeued, unknown

    def stale_for_reconciliation(
        self, db: Session, *, limit: int = 100
    ) -> list[LoopItemExecution]:
        """Return attempts whose Runtime truth must be queried."""

        return (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.status.in_(CAPACITY_STATUSES),
                LoopItemExecution.sync_state == SYNC_STALE,
                LoopItemExecution.runtime_device_id != "",
                LoopItemExecution.runtime_task_id != "",
            )
            .order_by(LoopItemExecution.observed_at.asc(), LoopItemExecution.id.asc())
            .limit(limit)
            .all()
        )

    def active_for_device_reconciliation(
        self,
        db: Session,
        *,
        owner_user_id: int,
        runtime_device_id: str,
        needs_confirmation_only: bool = False,
        limit: int = 100,
    ) -> list[LoopItemExecution]:
        """Return active attempts to reconcile when their device reconnects."""

        query = db.query(LoopItemExecution).filter(
            LoopItemExecution.executor_owner_user_id == owner_user_id,
            LoopItemExecution.runtime_device_id == runtime_device_id,
            LoopItemExecution.runtime_task_id != "",
            LoopItemExecution.status.in_(CAPACITY_STATUSES),
        )
        if needs_confirmation_only:
            query = query.filter(
                or_(
                    LoopItemExecution.sync_state == SYNC_STALE,
                    and_(
                        LoopItemExecution.status == STATUS_CLAIMED,
                        LoopItemExecution.observed_state == OBSERVED_ACCEPTED,
                    ),
                )
            )
        return query.order_by(LoopItemExecution.id.asc()).limit(limit).all()

    @staticmethod
    def _snapshot_terminal_status(status: str, turn: str) -> str | None:
        observations = {status, turn}
        if observations & {"failed", "error"}:
            return STATUS_FAILED
        if observations & {"cancelled", "canceled", "interrupted", "aborted"}:
            return STATUS_CANCELLED
        if observations & {"completed", "succeeded"}:
            return STATUS_COMPLETED
        return None

    def reconcile_runtime_snapshot(
        self,
        db: Session,
        *,
        execution_id: int,
        runtime_status: str,
        running: bool,
        turn_status: Optional[str] = None,
        source: str = "device_scan",
    ) -> Optional[LoopItemExecution]:
        """Apply a trusted snapshot and restore its missing activity projection."""

        row = lock_execution_for_update(db, execution_id)
        if row is None or row.status not in CAPACITY_STATUSES:
            return row
        logger.info(
            "[LoopItemExecution] Snapshot reconciliation source=%s execution=%s "
            "status=%s version=%s runtime_status=%s running=%s turn_status=%s",
            source,
            execution_id,
            row.status,
            row.version,
            runtime_status,
            running,
            turn_status,
        )
        normalized = runtime_status.lower().strip()
        normalized_turn = (turn_status or "").lower().strip()
        terminal = self._snapshot_terminal_status(normalized, normalized_turn)
        if authorization_revoked(row):
            if (
                running
                or normalized in {"running", "in_progress"}
                or (normalized != "missing" and terminal is None)
            ):
                db.commit()
                return row
            observed = {
                STATUS_COMPLETED: OBSERVED_SUCCEEDED,
                STATUS_FAILED: OBSERVED_FAILED,
            }.get(terminal, OBSERVED_CANCELLED)
            return self._transition_terminal(
                db,
                execution_id=execution_id,
                locked=row,
                terminal_status=STATUS_CANCELLED,
                observed_state=observed,
                note=None,
                content=None,
                expected_status=row.status,
                expected_version=row.version,
            )
        if normalized == "missing" and row.status == STATUS_CANCEL_REQUESTED:
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            return self.confirm_runtime_cancelled(
                db,
                execution_id=row.id,
                note="Runtime no longer reports the cancelled task",
            )
        if (
            normalized == "missing"
            and row.status == STATUS_CLAIMED
            and row.observed_state == OBSERVED_UNCONFIRMED
            and row.termination_reason == "start_confirmation_timeout"
            and not loop_datetime_value_is_unset(row.start_requested_at)
        ):
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            return self.fail(
                db,
                execution_id=row.id,
                error=(
                    "Runtime confirmed that the task does not exist after "
                    "start confirmation timed out"
                ),
                note="Runtime task was missing after an unconfirmed start",
                requeue_infra=True,
                expected_status=STATUS_CLAIMED,
                expected_version=row.version,
            )
        if running or normalized in {"running", "in_progress"}:
            now = utcnow()
            next_status = (
                STATUS_CANCEL_REQUESTED
                if row.status == STATUS_CANCEL_REQUESTED
                else STATUS_RUNNING
            )
            row.status = next_status
            row.observed_state = OBSERVED_RUNNING
            row.sync_state = SYNC_IN_SYNC
            row.error_message = ""
            row.termination_reason = ""
            row.observed_at = now
            if loop_datetime_value_is_unset(row.started_at):
                row.started_at = now
            row.version += 1
            self._set_automation_run_status(db, row, "running")
            db.flush()
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            db.commit()
            db.refresh(row)
            self.push_linked_activity_after_commit(db, execution=row)
            return row
        if terminal == STATUS_COMPLETED:
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            return self.complete(
                db,
                execution_id=row.id,
                note="Runtime reconciled",
                content="",
                expected_status=row.status,
                expected_version=row.version,
                reconciled=True,
            )
        if terminal == STATUS_FAILED:
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            return self.fail(
                db,
                execution_id=row.id,
                error="Runtime reported a failed task during reconciliation",
                requeue=True,
                expected_status=row.status,
                expected_version=row.version,
                termination_reason="runtime_reconciled_failed",
            )
        if terminal == STATUS_CANCELLED:
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            return self._transition_terminal(
                db,
                execution_id=row.id,
                terminal_status=STATUS_CANCELLED,
                note="Runtime reconciled cancellation",
                content="AI execution was cancelled.",
                observed_state=OBSERVED_CANCELLED,
                observed_at=utcnow(),
                expected_status=row.status,
                expected_version=row.version,
                termination_reason="runtime_reconciled_cancelled",
            )
        if normalized in {"accepted", "active", "pending", "queued", "starting"}:
            now = utcnow()
            row.observed_state = OBSERVED_ACCEPTED
            row.sync_state = SYNC_IN_SYNC
            row.error_message = ""
            row.termination_reason = ""
            row.observed_at = now
            row.heartbeat_at = now
            row.lease_expires_at = now + timedelta(seconds=DEFAULT_LEASE_SECONDS)
            row.version += 1
            db.flush()
            self.open_execution_activity(
                db,
                execution=row,
                commit=False,
                push=False,
            )
            db.commit()
            db.refresh(row)
            self.push_linked_activity_after_commit(db, execution=row)
            return row
        row.sync_state = SYNC_DIVERGED
        row.error_message = (
            f"Runtime returned unrecognized status '{runtime_status or 'missing'}'"
        )[:2000]
        row.version += 1
        db.flush()
        self.open_execution_activity(
            db,
            execution=row,
            commit=False,
            push=False,
        )
        db.commit()
        db.refresh(row)
        self.push_linked_activity_after_commit(db, execution=row)
        return row

    def stall_scan(
        self,
        db: Session,
        *,
        now: Optional[datetime] = None,
        text_timeout_seconds: int = DEFAULT_STALL_TEXT_TIMEOUT_SECONDS,
    ) -> list[LoopItemExecution]:
        """Request cancellation for runs with no AI text for a long time.

        Lease renewal keeps event-flowing runs alive forever, which includes
        runaway tool loops that never emit assistant text. A delivered run is
        never terminalized from this timeout alone: it remains capacity-holding
        in ``cancel_requested`` until Runtime acknowledges the stop. Returns
        the cancellation intents so callers can emit the Runtime RPC.
        """

        current = now or utcnow()
        threshold = current - timedelta(seconds=text_timeout_seconds)
        candidates = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.status == STATUS_RUNNING,
                ~loop_datetime_is_unset(LoopItemExecution.started_at),
                LoopItemExecution.started_at < threshold,
            )
            .all()
        )
        stalled: list[LoopItemExecution] = []
        for execution in candidates:
            produced_text = _agent_text_produced(db, execution)
            # None means the run exposes no probeable identity, so a stall can
            # never be proven; True means real progress.
            if produced_text is None or produced_text:
                continue
            requested = self.cancel(
                db,
                execution_id=execution.id,
                note=(
                    f"AI 执行超过 {text_timeout_seconds // 60} 分钟未产生任何输出，"
                    "已自动停止（疑似卡死）"
                ),
            )
            stalled.append(requested)
        return stalled

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _get_for_creator(
        self, db: Session, execution_id: int, user_id: int
    ) -> LoopItemExecution:
        row = db.get(LoopItemExecution, execution_id)
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Execution not found")
        agent = (
            db.get(ProjectChatAgent, row.agent_id)
            if row.uses_runner_routing and row.agent_id
            else None
        )
        approving_user_id = (
            agent.created_by_user_id
            if agent is not None
            else row.executor_owner_user_id
        )
        if approving_user_id != user_id:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "Only the executor owner can approve or reject this run",
            )
        return row


loop_item_execution_service = LoopItemExecutionService()
