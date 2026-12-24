# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cloud TODO lifecycle and runtime Task associations."""

from __future__ import annotations

import hashlib
import io
import logging
import tempfile
import uuid
from datetime import datetime, timezone
from typing import Any, BinaryIO, Callable

from fastapi import HTTPException, status
from sqlalchemy import (
    Integer,
    String,
    and_,
    bindparam,
    cast,
    func,
    literal,
    or_,
    select,
)
from sqlalchemy.orm import Session, aliased

from app.core.config import settings
from app.db.timezone import database_datetime_as_utc
from app.models.cloud_project import (
    CloudProject,
    LoopItemTaskBinding,
)
from app.models.delivery import (
    LoopItem,
    LoopItemAttachment,
    LoopItemCollaborator,
    LoopItemComment,
    ProjectAutomationRule,
    ProjectChatAgent,
    adapt_loop_node_values_for_dialect,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
    loop_node_non_nullable_attributes,
)
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.task import TaskResource
from app.models.user import User
from app.schemas.base_role import BaseRole, has_permission
from app.schemas.delivery import (
    LoopItemCreate,
    LoopItemReorder,
    LoopItemTaskBind,
    LoopItemUpdate,
)
from app.schemas.issue_workflow import (
    IssueWorkflowInstance,
    ProjectWorkflowDefinition,
    instantiate_workflow,
)
from app.schemas.project_chat import LoopItemApproval, LoopItemAssign
from app.services.cloud_projects.access import (
    CloudProjectAccess,
    IssueAction,
    IssuePermissions,
    issue_permissions,
    issue_update_actions,
    require_cloud_project_role,
    require_issue_action,
)
from app.services.delivery.storage import (
    DeliveryStorageUnavailableError,
    delivery_storage,
)
from app.services.issue_badges import issue_badges
from app.services.loop_item_executions.service import (
    execution_ai_state_from_resources,
    execution_display_state,
    execution_human_waiting_since,
    execution_processing_actor,
    loop_item_execution_service,
)
from app.services.loop_item_executions.wake import wake_robot_creator
from app.services.loop_item_history_actor import automation_history_actor
from app.services.loop_item_status_history import (
    STATUS_HISTORY_KEY,
    UNLINKED_ISSUE_STATUSES,
    automatic_project_status,
    project_board_statuses,
    write_status_change,
)
from app.services.loop_item_unread import (
    activity_read_sequence,
    advance_content_revision,
    content_revision,
    initialize_content_revision,
    is_unread,
    mark_loop_item_read,
)
from app.services.loop_items.access import (
    can_view_item,
    default_issue_security,
    invited_project_issue_filter,
    issue_participation_filter,
    item_security,
    related_item_filter,
    require_active_issue_user,
    require_item_access,
    visible_item_filter,
)
from app.services.loop_items.change_requests import update_change_request_source
from app.services.loop_items.ordering import (
    persist_sibling_order,
    position_siblings,
    sibling_items,
)
from app.services.loop_items.participation import (
    invited_issue_summary,
    participating_item_filter,
)
from app.services.loop_items.read_context import LoopItemReadContext
from app.services.loop_items.task_bindings import (
    active_task_binding_query,
    owned_binding_cancellation_targets,
    uncovered_binding_cancellation_targets,
)
from app.services.project_automation_domain import (
    require_creation_assignment,
    runnable_wegent_team,
    status_automation_target,
)
from app.services.project_chat.service import ProjectChatService, bot_config
from app.services.project_milestones import require_milestone
from app.services.runtime_cancellation import emit_runtime_cancellations
from app.stores.tasks import task_store
from app.utils.schedule_time import normalize_schedule_datetime
from shared.telemetry.decorators import trace_sync

TASK_AI_STATE_KEY = "ai_state"
ASSIGNMENT_HISTORY_KEY = "assignment_history"
MY_WORK_ITEM_LIMIT = 100

# Statuses in which a Run may still own a real process, so replacing or
# deleting its Issue has to request cancellation first.
CANCELLABLE_EXECUTION_STATUSES = {
    "pending_approval",
    "queued",
    "waiting_runtime",
    "waiting_device",
    "claimed",
    "running",
    "cancel_requested",
}

logger = logging.getLogger(__name__)


def _execution_needs_runtime_cancellation(execution: Any) -> bool:
    """Report whether a cancelled Run still has a runtime to stop."""

    return bool(
        (
            execution.status == "cancel_requested"
            and execution.runtime_device_id
            and execution.runtime_task_id
        )
        or (execution.team_id and execution.backend_task_id)
    )


def _task_binding_metadata(
    values: LoopItemTaskBind, *, include_workflow_node: bool = True
) -> dict[str, object]:
    metadata: dict[str, object] = {}
    if values.stand_in_pending is not None:
        metadata["stand_in_pending"] = values.stand_in_pending
    if values.wegent_team_id is not None:
        metadata["wegent_team_id"] = values.wegent_team_id
    if include_workflow_node and values.workflow_node_id:
        metadata["workflow_node_id"] = values.workflow_node_id
    if values.model_selection:
        metadata["model_selection"] = values.model_selection.model_dump(by_alias=True)
    if values.execution_context:
        allowed_context = {
            key: value.strip()
            for key, value in values.execution_context.items()
            if key
            in {
                "runtime",
                "providerInstanceId",
                "threadId",
                "workspacePath",
                "workspaceKind",
                "worktreeId",
            }
            and isinstance(value, str)
            and value.strip()
        }
        if allowed_context:
            metadata["execution_context"] = allowed_context
    for key in (
        "stand_in_conversation_id",
        "human_assignment_id",
        "dispatch_id",
        "dispatch_round_id",
        "assignment_id",
        "issue_assignment_id",
    ):
        value = getattr(values, key)
        if value:
            metadata[key] = value
    return metadata


class LoopItemService:
    @staticmethod
    def _project_status_ids(project: CloudProject) -> list[str]:
        return [status_id for status_id, _ in project_board_statuses(project)]

    def _require_internal_task_project(
        self,
        db: Session,
        cloud_project_id: int,
        user_id: int,
        required_role: BaseRole = BaseRole.Viewer,
    ) -> CloudProjectAccess:
        access = require_cloud_project_role(
            db, cloud_project_id, user_id, BaseRole.Viewer
        )
        if not has_permission(access.role, required_role):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Insufficient permission")
        self._require_local_task_provider(access.project)
        return access

    @staticmethod
    def _require_local_task_provider(project: CloudProject) -> None:
        if project.task_provider != "local":
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                (
                    f"Project tasks are provided by {project.task_provider}; "
                    "use the local Issue provider"
                ),
            )

    def _item_permissions(
        self,
        db: Session,
        access: CloudProjectAccess,
        item: LoopItem,
        user_id: int,
    ) -> tuple[bool, bool]:
        permissions = issue_permissions(
            access,
            issue_creator_user_id=item.created_by_user_id,
            user_id=user_id,
        )
        can_view_detail = can_view_item(db, access, item, user_id)
        return can_view_detail, permissions.edit_content

    def response_values(
        self,
        db: Session,
        item: LoopItem,
        user_id: int,
        access: CloudProjectAccess | None = None,
        *,
        read_context: LoopItemReadContext | None = None,
    ) -> dict[str, object]:
        if not item.cloud_project_id:
            access = None
        elif access is None:
            access = require_item_access(db, item, user_id)
        context = read_context or LoopItemReadContext.load(db, [item], user_id, access)
        can_view_detail = item.id in context.visible_ids
        if access is None and not can_view_detail:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        permissions = (
            issue_permissions(
                access,
                issue_creator_user_id=item.created_by_user_id,
                user_id=user_id,
            )
            if access
            else IssuePermissions(
                edit_content=True, comment=True, assign=True, execute=False
            )
        )
        values = {
            **item.__dict__,
            "created_at": database_datetime_as_utc(db, item.created_at),
            "updated_at": database_datetime_as_utc(db, item.updated_at),
            "invited_only": bool(access and access.invited_only),
            "can_view_detail": can_view_detail,
            "can_edit": permissions.edit_content,
            "security_level": (
                item_security(item, access.project) if access else "related"
            ),
            "permissions": {
                "edit_content": permissions.edit_content,
                "comment": permissions.comment,
                "assign": permissions.assign,
                "execute": permissions.execute,
            },
        }
        if item.assignee_user_id:
            assignee = context.users.get(item.assignee_user_id)
            values["assignee_name"] = assignee.user_name if assignee else None
        creator = context.users.get(item.created_by_user_id)
        values["created_by_user_name"] = creator.user_name if creator else None
        if item.assignee_agent_id:
            agent = context.agents.get(item.assignee_agent_id)
            values["assignee_agent_name"] = agent.name if agent else None
        if item.assignee_team_id:
            team = context.teams.get(item.assignee_team_id)
            values["assignee_team_name"] = team.name if team else None
        metadata = item.metadata_json if isinstance(item.metadata_json, dict) else {}
        if can_view_detail and metadata.get("collaboration_group_assignment_key"):
            from app.services.issue_coordination import coordination_view

            values["coordination"] = coordination_view(
                db, item, user_id, permissions.execute
            )
        values["badges"] = issue_badges(metadata) if can_view_detail else []
        participants = metadata.get("resource_participants")
        values["resource_participants"] = (
            participants if can_view_detail and isinstance(participants, list) else []
        )
        group = metadata.get("collaboration_group")
        if item.assignee_user_id or item.assignee_agent_id or item.assignee_team_id:
            group = None
        values["assignee_group_id"] = (
            group.get("id") if isinstance(group, dict) else None
        )
        values["assignee_group_name"] = (
            group.get("name") if isinstance(group, dict) else None
        )
        if access is None:
            self._project_unlinked_issue_fields(item, metadata, values)
        values["content_revision"] = content_revision(metadata)
        values["activity_read_sequence"] = activity_read_sequence(metadata, user_id)
        values["is_unread"] = is_unread(metadata, user_id)
        automation = metadata.get("automation")
        values["automation"] = automation if isinstance(automation, dict) else None
        ai_state = metadata.get(TASK_AI_STATE_KEY)
        values["human_requests"] = metadata.get("human_requests", [])
        values["ai_state"] = self._present_cached_ai_state(
            db, item, ai_state, messages=context.messages
        )
        assignment_history = metadata.get(ASSIGNMENT_HISTORY_KEY)
        values["assignment_history"] = (
            assignment_history if isinstance(assignment_history, list) else []
        )
        status_history = metadata.get(STATUS_HISTORY_KEY)
        values["status_history"] = (
            status_history if isinstance(status_history, list) else []
        )
        # Surface the newest run even after it ends, so a terminal failure is
        # visible to the UI instead of silently disappearing from the task.
        execution = context.executions.get(item.id)
        values["execution_id"] = execution.id if execution else None
        values["execution_state"] = (
            execution_display_state(execution) if execution else None
        )
        values["execution_control_state"] = execution.status if execution else None
        values["execution_observed_state"] = (
            execution.observed_state if execution else None
        )
        values["execution_sync_state"] = execution.sync_state if execution else None
        values["execution_attempt_no"] = execution.attempt_no if execution else None
        values["execution_last_event_seq"] = (
            execution.last_event_seq if execution else None
        )
        values["queued_at"] = execution.queued_at if execution else None
        values["execution_note"] = (
            execution.execution_note or None if execution else None
        )
        values["execution_error"] = (
            execution.error_message or None if execution else None
        )
        values["can_approve"] = can_view_detail and self._can_approve_run(
            db,
            item=item,
            execution=execution,
            user_id=user_id,
            agents=context.agents,
            check_live_group=read_context is None,
        )
        values["approval"] = self._approval_view(execution)
        values["human_task_binding"] = context.human_bindings.get(item.id)
        if execution is not None:
            values["ai_state"] = execution_ai_state_from_resources(
                execution,
                existing=values["ai_state"],
                agent=context.agents.get(execution.agent_id),
                team=context.teams.get(execution.team_id),
            )
        projected_ai_state = values["ai_state"]
        values["processing_actor"] = execution_processing_actor(
            execution, projected_ai_state
        )
        values["human_waiting_since"] = execution_human_waiting_since(execution)
        if isinstance(projected_ai_state, dict):
            logger.info(
                "[LoopItem] Response includes task AI state: "
                "project_id=%s task_id=%s task_status=%s ai_status=%s "
                "message_id=%s runtime_device_id=%s runtime_task_id=%s "
                "lease_expires_at=%s",
                item.cloud_project_id,
                item.id,
                item.status,
                projected_ai_state.get("status"),
                projected_ai_state.get("project_chat_message_id"),
                projected_ai_state.get("runtime_device_id"),
                projected_ai_state.get("runtime_task_id"),
                projected_ai_state.get("lease_expires_at"),
            )
        if not can_view_detail:
            values["description"] = ""
        return values

    @staticmethod
    def _project_unlinked_issue_fields(
        item: LoopItem, metadata: dict[str, Any], values: dict[str, Any]
    ) -> None:
        values["cloud_project_id"] = ""
        values["sequence_number"] = 0
        values["parent_id"] = item.parent_id or None
        values["assignee_user_id"] = item.assignee_user_id or None
        if loop_datetime_value_is_unset(item.due_at):
            values["due_at"] = None
            due = metadata.get("due_at")
            if isinstance(due, str):
                try:
                    values["due_at"] = datetime.fromisoformat(due)
                except ValueError:
                    pass
        assignee = metadata.get("assignee_resource")
        if not isinstance(assignee, dict) or assignee.get("kind") not in {
            "agent",
            "group",
        }:
            return
        assignee_id = assignee.get("id")
        if type(assignee_id) is not int or assignee_id <= 0:
            return
        key = f"assignee_{assignee['kind']}"
        values[f"{key}_id"] = str(assignee_id)
        for resource in values["resource_participants"]:
            if (
                isinstance(resource, dict)
                and resource.get("kind") == assignee["kind"]
                and resource.get("id") == assignee_id
            ):
                values[f"{key}_name"] = resource.get("name")
                break

    def response_values_many(
        self,
        db: Session,
        items: list[LoopItem],
        user_id: int,
        *,
        access: CloudProjectAccess | None,
        read_context: LoopItemReadContext | None = None,
    ) -> list[dict[str, object]]:
        context = read_context or LoopItemReadContext.load(db, items, user_id, access)
        return [
            self.response_values(db, item, user_id, access, read_context=context)
            for item in items
        ]

    def _present_cached_ai_state(
        self,
        db: Session,
        item: LoopItem,
        ai_state: object,
        *,
        messages: dict[tuple[str, str], ProjectChatMessage] | None = None,
    ) -> dict[str, object] | None:
        """Return a read-only presentation for legacy task AI metadata."""

        if not isinstance(ai_state, dict):
            return None
        state: dict[str, object] = dict(ai_state)
        normalized = str(state.get("status") or "").lower()
        terminal = {
            "completed": "succeeded",
            "success": "succeeded",
            "succeeded": "succeeded",
            "error": "failed",
            "failed": "failed",
            "failure": "failed",
            "interrupted": "failed",
            "canceled": "cancelled",
            "cancelled": "cancelled",
        }.get(normalized)
        if terminal is not None:
            state["status"] = terminal
            return state

        message_id = state.get("project_chat_message_id")
        message = None
        if isinstance(message_id, str) and message_id:
            message = (
                messages.get((item.id, message_id))
                if messages is not None
                else (
                    db.query(ProjectChatMessage)
                    .filter(
                        ProjectChatMessage.message_id == message_id,
                        ProjectChatMessage.task_id == item.id,
                        loop_datetime_is_unset(ProjectChatMessage.deleted_at),
                    )
                    .first()
                )
            )
        if message is not None and message.status in {"completed", "failed"}:
            state["status"] = "succeeded" if message.status == "completed" else "failed"
            state["lease_expires_at"] = None
            completed_at = database_datetime_as_utc(db, message.updated_at).isoformat()
            state["completed_at"] = completed_at
            state["updated_at"] = completed_at
            if message.status == "failed" and message.content:
                state["last_error"] = message.content[:10_000]
            return state

        lease_expires_at = state.get("lease_expires_at")
        parsed_expiry = (
            self._parse_ai_state_datetime(lease_expires_at)
            if isinstance(lease_expires_at, str)
            else None
        )
        if message is None or parsed_expiry is None or parsed_expiry < self._now():
            state["status"] = "unknown"
            state["sync_state"] = "stale"
        return state

    @staticmethod
    def _parse_ai_state_datetime(value: str) -> datetime | None:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is not None:
            parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
        return parsed

    def _get_item_row(
        self,
        db: Session,
        item_id: str,
        *,
        include_deleted: bool = False,
        for_update: bool = False,
        project_id: str | None = None,
    ) -> LoopItem:
        query = db.query(LoopItem).filter(LoopItem.id == item_id)
        if project_id is not None:
            query = query.filter(LoopItem.cloud_project_id == project_id)
        if not include_deleted:
            query = query.filter(loop_datetime_is_unset(LoopItem.deleted_at))
        if for_update:
            query = query.populate_existing().with_for_update()
        item = query.first()
        if item is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        return item

    def _require_item_access(
        self,
        db: Session,
        item: LoopItem,
        user_id: int,
        *,
        action: IssueAction | None = None,
        access: CloudProjectAccess | None = None,
    ) -> CloudProjectAccess:
        access = access or require_item_access(db, item, user_id)
        can_view_detail, _ = self._item_permissions(db, access, item, user_id)
        if not can_view_detail:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        if action is not None:
            require_issue_action(
                access,
                action=action,
                issue_creator_user_id=item.created_by_user_id,
                user_id=user_id,
            )
        return access

    def ensure_collaborator(
        self,
        db: Session,
        item: LoopItem,
        collaborator_user_id: int,
        added_by_user_id: int,
        source: str,
        *,
        commit: bool = True,
    ) -> LoopItemCollaborator:
        """Ensure one active user explicitly participates in this Issue only."""

        require_active_issue_user(db, collaborator_user_id)
        project = (
            db.get(CloudProject, str(item.cloud_project_id))
            if item.cloud_project_id
            else None
        )
        if project is not None and project.task_provider in {"github", "gitlab"}:
            from app.services.loop_items.external_provider import (
                external_loop_item_provider,
            )

            if external_loop_item_provider._item_number(project, item.id) is None:
                raise HTTPException(404, "TODO not found")
        collaborator = (
            db.query(LoopItemCollaborator)
            .filter(
                LoopItemCollaborator.loop_item_id == item.id,
                LoopItemCollaborator.user_id == collaborator_user_id,
            )
            .first()
        )
        created = collaborator is None
        if collaborator is None:
            collaborator = LoopItemCollaborator(
                loop_item_id=item.id,
                user_id=collaborator_user_id,
                source=source,
                added_by_user_id=added_by_user_id,
            )
            db.add(collaborator)
        promoted = (
            not item.cloud_project_id and collaborator.source == "team_invitation"
        ) or (
            project is not None
            and project.task_provider != "local"
            and source == "manual"
            and collaborator.source != "manual"
        )
        if promoted:
            collaborator.source = source
        if (created or promoted) and not item.cloud_project_id:
            item.version += 1
            item.updated_at = self._now()
        if (
            (created or (promoted and project is not None))
            and source == "manual"
            and collaborator_user_id
            not in (
                item.created_by_user_id,
                item.assignee_user_id,
            )
        ):
            from app.services.notification_copy import PersonalIssueInvitationTarget
            from app.services.notification_target import board_notification_target
            from app.services.wework_notifications import notify_issue_participation

            notify_issue_participation(
                db,
                user_id=collaborator_user_id,
                actor_user_id=added_by_user_id,
                target=(
                    board_notification_target(db, project, item)
                    if project is not None
                    else PersonalIssueInvitationTarget(item.id, item.title)
                ),
            )
        # The provider index may have been restored even for an existing invitation.
        if commit:
            db.commit()
            db.refresh(collaborator)
        return collaborator

    @staticmethod
    def _index_snapshot(item: LoopItem | None) -> tuple[object, ...] | None:
        if item is None:
            return None
        return (
            item.title,
            item.status,
            item.priority,
            item.completed_at,
            item.deleted_at,
        )

    def _participant_issue(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        project_id: str | None,
        *,
        edit: bool,
    ) -> LoopItem | None:
        from app.services.loop_items.external_provider import (
            external_loop_item_provider,
        )

        resolved = external_loop_item_provider.find_project(db, item_id)
        if resolved:
            project, number = resolved
            if item_id != f"{project.project_key}-{number}" or (
                project_id is not None and str(project.id) != str(project_id)
            ):
                raise HTTPException(404, "TODO not found")
            # Avoid holding a row lock across the provider request.
            item = db.get(LoopItem, item_id)
            snapshot = self._index_snapshot(item)
            detail = external_loop_item_provider.participant_detail(
                db, project, number, user_id
            )
            if edit and not detail["can_edit"]:
                raise HTTPException(403, "Insufficient permission")
            if edit:
                if item is None:
                    # Serialize first invitations before taking a missing-row gap lock.
                    db.get(CloudProject, project.id, with_for_update=True)
                item = db.get(
                    LoopItem, item_id, with_for_update=True, populate_existing=True
                )
            unchanged = snapshot == self._index_snapshot(item)
            if item is not None and item.cloud_project_id != project.id:
                raise HTTPException(404, "TODO not found")
            if item is not None and not loop_datetime_value_is_unset(item.deleted_at):
                if not (item.metadata_json or {}).get("external_index"):
                    raise HTTPException(404, "TODO not found")
                if not edit:
                    return None
                if detail["invited_only"] or not unchanged:
                    raise HTTPException(404, "TODO not found")
                item.deleted_at = None
                external_loop_item_provider.clear_index_assignment(item)
                item.assignee_user_id = detail["assignee_user_id"] or 0
            if edit and item is not None and unchanged:
                item.title = detail["title"]
                item.status = detail["status"]
                item.priority = detail["priority"]
                item.completed_at = external_loop_item_provider._completion_time(
                    detail, item.status
                )
            if edit and detail["invited_only"]:
                invitation = (
                    db.query(LoopItemCollaborator.id)
                    .filter_by(loop_item_id=item_id, user_id=user_id, source="manual")
                    .with_for_update()
                    .first()
                )
                if item is None or invitation is None:
                    raise HTTPException(404, "TODO not found")
            if edit and item is None:
                item = external_loop_item_provider.shadow_row(detail)
                db.add(item)
                db.flush()
            return item
        item = self._get_item_row(db, item_id, project_id=project_id, for_update=edit)
        self._require_issue_access(
            db,
            item,
            user_id,
            allow_no_project=True,
            action=IssueAction.EDIT_CONTENT if edit else None,
        )
        return item

    def list_collaborators(
        self, db: Session, item_id: str, user_id: int, *, project_id: str | None = None
    ) -> list[dict[str, object]]:
        item = self._participant_issue(db, item_id, user_id, project_id, edit=False)
        if item is None:
            return []
        rows = (
            db.query(LoopItemCollaborator, User)
            .join(User, User.id == LoopItemCollaborator.user_id)
            .filter(
                LoopItemCollaborator.loop_item_id == item_id,
                LoopItemCollaborator.source.is_distinct_from("team_invitation"),
            )
            .order_by(LoopItemCollaborator.created_at, LoopItemCollaborator.id)
            .all()
        )
        return [
            {
                **collaborator.__dict__,
                "user_name": collaborator_user.user_name,
                "email": collaborator_user.email if item.cloud_project_id else None,
            }
            for collaborator, collaborator_user in rows
        ]

    def add_collaborator(
        self,
        db: Session,
        item_id: str,
        collaborator_user_id: int,
        user_id: int,
        *,
        project_id: str | None = None,
    ) -> dict[str, object]:
        item = self._participant_issue(db, item_id, user_id, project_id, edit=True)
        assert item is not None
        if not item.cloud_project_id and item.created_by_user_id != user_id:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN, "Only the creator can manage invitations"
            )
        project_issue = bool(item.cloud_project_id)
        collaborator = self.ensure_collaborator(
            db, item, collaborator_user_id, user_id, "manual"
        )
        recipient = db.get(User, collaborator_user_id)
        return {
            **collaborator.__dict__,
            "user_name": recipient.user_name,
            "email": recipient.email if project_issue else None,
        }

    @trace_sync("loop_items.create", tracer_name="backend")
    def create(
        self,
        db: Session,
        cloud_project_id: int,
        user_id: int,
        values: LoopItemCreate,
        *,
        commit: bool = True,
        automation_context: dict[str, Any] | None = None,
        instruction: str | None = None,
        assign_creator_if_unassigned: bool = True,
        apply_project_workflow: bool = True,
        before_insert: Callable[[CloudProject], None] | None = None,
    ) -> LoopItem:
        self._require_internal_task_project(
            db,
            cloud_project_id,
            user_id,
            BaseRole.Developer,
        )
        return self._create(
            db,
            cloud_project_id,
            user_id,
            values,
            commit=commit,
            automation_context=automation_context,
            instruction=instruction,
            assign_creator_if_unassigned=assign_creator_if_unassigned,
            apply_project_workflow=apply_project_workflow,
            before_insert=before_insert,
        )

    def create_feedback(
        self,
        db: Session,
        project: CloudProject,
        user_id: int,
        title: str,
        description: str,
        report_id: str,
        *,
        can_edit: bool,
    ) -> LoopItem:
        if str(project.id) != settings.WEWORK_FEEDBACK_PROJECT_ID.strip():
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Invalid feedback project")
        self._require_local_task_provider(project)
        # A report grants no assignment, workflow or project privileges.
        item = self._create(
            db,
            project.id,
            user_id,
            LoopItemCreate(
                title=title, description=description, tags=["feedback", "wework"]
            ),
            commit=False,
            assign_creator_if_unassigned=can_edit,
            apply_project_workflow=can_edit,
            notify_creator=can_edit,
        )
        # The caller commits the Issue and its reporter-scoped receipt together.
        item.metadata_json = {**item.metadata_json, "feedback_report_id": report_id}
        return item

    def _create(
        self,
        db: Session,
        cloud_project_id: int,
        user_id: int,
        values: LoopItemCreate,
        *,
        commit: bool = True,
        automation_context: dict[str, Any] | None = None,
        instruction: str | None = None,
        assign_creator_if_unassigned: bool = True,
        apply_project_workflow: bool = True,
        notify_creator: bool = True,
        before_insert: Callable[[CloudProject], None] | None = None,
    ) -> LoopItem:
        parent = None
        if values.parent_id is not None:
            parent = self._require_parent(db, values.parent_id, cloud_project_id)
            self._require_item_access(db, parent, user_id)
        project = (
            db.query(CloudProject)
            .filter(CloudProject.id == cloud_project_id)
            .with_for_update()
            .populate_existing()
            .one()
        )
        if values.request_id:
            existing = (
                db.query(LoopItem)
                .filter(
                    LoopItem.cloud_project_id == cloud_project_id,
                    LoopItem.created_by_user_id == user_id,
                    LoopItem.metadata_json["creation_request_id"].as_string()
                    == values.request_id,
                )
                .with_for_update()
                .first()
            )
            if existing is not None:
                self._require_item_access(db, existing, user_id)
                if not loop_datetime_value_is_unset(existing.deleted_at):
                    raise HTTPException(
                        status.HTTP_409_CONFLICT, "Created TODO has been archived"
                    )
                return existing
        # Select under the project lock and only for a new Issue. Replays
        # cannot acquire a rule or grant created after the original insert.
        if before_insert is not None:
            before_insert(project)
        sequence = project.next_item_number
        project.next_item_number += 1
        payload = values.model_dump(
            exclude={
                "assignment_pending",
                "notify_assignee",
                "runner_selection",
                "personal_task",
                "request_id",
            }
        )
        runner_selection = (
            values.runner_selection.model_dump(exclude_none=True)
            if values.runner_selection is not None
            else (automation_context or {}).get("runner_selection")
        )
        milestone_id = payload.pop("milestone_id", None)
        require_milestone(db, project.id, milestone_id)
        tags = payload.pop("tags")
        explicit_workflow = values.workflow
        explicit_execution_config = values.execution_config
        payload.pop("workflow", None)
        payload.pop("execution_config", None)
        payload.pop("automation_rule_id", None)
        agent_id = payload.get("assignee_agent_id")
        team_id = payload.get("assignee_team_id")
        group_id = payload.pop("assignee_group_id", None)
        collaboration_group: dict[str, Any] | None = None
        payload["assignee_agent_id"] = agent_id or ""
        task_metadata: dict[str, Any] = {}
        if values.request_id:
            task_metadata["creation_request_id"] = values.request_id
        if milestone_id is not None:
            task_metadata["milestone_id"] = milestone_id
        task_metadata["security_level"] = (
            "related"
            if parent is not None and item_security(parent, project) == "related"
            else default_issue_security(project)
        )
        if explicit_workflow is not None:
            task_metadata["workflow"] = explicit_workflow.model_dump()
        elif values.parent_id is None and apply_project_workflow:
            project_metadata = (
                project.metadata_json if isinstance(project.metadata_json, dict) else {}
            )
            raw_definition = project_metadata.get("workflow_definition")
            if isinstance(raw_definition, dict):
                definition = ProjectWorkflowDefinition.model_validate(raw_definition)
                if (
                    definition.stage_mode == "dag"
                    or definition.advancement_policy == "ai"
                ):
                    workflow = instantiate_workflow(definition)
                    if (
                        workflow.advancement_policy == "ai"
                        and workflow.ai_automation_rule_id
                    ):
                        rule = db.get(
                            ProjectAutomationRule,
                            workflow.ai_automation_rule_id,
                        )
                        if rule is not None:
                            from app.services.issue_execution_configuration import (
                                project_automation_execution_config,
                            )

                            workflow.execution_config = (
                                project_automation_execution_config(
                                    db,
                                    rule,
                                    issue_creator_user_id=user_id,
                                )
                            )
                    task_metadata["workflow"] = workflow.model_dump()
        if "workflow" in task_metadata:
            workflow = IssueWorkflowInstance.model_validate(task_metadata["workflow"])
            if workflow.advancement_policy == "ai" and workflow.ai_automation_rule_id:
                from app.services.issue_execution_configuration import (
                    require_coordinator_execution_config,
                )

                require_coordinator_execution_config(workflow.execution_config)
        if explicit_execution_config is not None:
            task_metadata["execution_config"] = explicit_execution_config.model_dump(
                mode="json"
            )
        if automation_context is not None:
            task_metadata["automation"] = {
                **automation_context,
                **({"prompt": instruction} if instruction is not None else {}),
            }
        if agent_id:
            agent = db.get(ProjectChatAgent, agent_id)
            if (
                agent is None
                or str(agent.cloud_project_id) != str(cloud_project_id)
                or agent.status != "active"
            ):
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "AI assignee is not active in this project",
                )
            from app.services.collaboration_permissions import (
                collaboration_permission_service,
            )

            collaboration_permission_service.require_project_agent(
                db, project.id, agent.id
            )
            payload["assignee_user_id"] = None
            payload["assignee_team_id"] = None
            self.record_assignment_change(
                task_metadata,
                user_id,
                "agent",
                agent.id,
                agent.title or agent.name,
                automation_context=automation_context,
            )
            if explicit_execution_config is None and automation_context is None:
                from app.services.issue_execution_configuration import (
                    execution_context,
                    project_robot_execution_config,
                )

                explicit_execution_config = project_robot_execution_config(db, agent)
                task_metadata["execution_config"] = (
                    explicit_execution_config.model_dump(mode="json")
                )
                automation_context = execution_context(
                    explicit_execution_config,
                    runtime_subject_user_id=int(agent.created_by_user_id or user_id),
                )
        elif team_id:
            team = runnable_wegent_team(db, user_id, team_id, project_id=project.id)
            payload["assignee_user_id"] = None
            payload["assignee_agent_id"] = ""
            self.record_assignment_change(
                task_metadata,
                user_id,
                "team",
                str(team.id),
                team.name,
                automation_context=automation_context,
            )
        elif group_id:
            from app.services.workspaces.service import workspace_service

            collaboration_group = next(
                (
                    entry
                    for entry in workspace_service.list_project_collaboration_groups(
                        db, cloud_project_id, user_id
                    )
                    if str(entry["id"]) == group_id
                ),
                None,
            )
            if collaboration_group is None:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Collaboration group is not in this project",
                )
            payload["assignee_user_id"] = None
            payload["assignee_agent_id"] = ""
            payload["assignee_team_id"] = None
            task_metadata["collaboration_group"] = {
                "id": str(collaboration_group["id"]),
                "name": str(collaboration_group["name"]),
            }
            from app.services.collaboration_group_execution import new_assignment_key

            task_metadata["collaboration_group_assignment_key"] = new_assignment_key()
            self.record_assignment_change(
                task_metadata,
                user_id,
                "group",
                str(collaboration_group["id"]),
                str(collaboration_group["name"]),
                automation_context=automation_context,
            )
        elif payload.get("assignee_user_id") is None and assign_creator_if_unassigned:
            payload["assignee_user_id"] = user_id
            self.record_assignment_change(
                task_metadata,
                user_id,
                "user",
                str(user_id),
                None,
                automation_context=automation_context,
            )
        elif payload.get("assignee_user_id"):
            self.record_assignment_change(
                task_metadata,
                user_id,
                "user",
                str(payload["assignee_user_id"]),
                None,
                automation_context=automation_context,
            )
        if values.personal_task:
            if payload.get("assignee_user_id") != user_id:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Personal work must belong to its creator",
                )
            task_metadata["personal_task_assignment_at"] = task_metadata[
                ASSIGNMENT_HISTORY_KEY
            ][-1]["at"]
        configured_statuses = self._project_status_ids(project)
        requested_status = payload.get("status")
        if requested_status is None:
            payload["status"] = configured_statuses[0] if configured_statuses else ""
        elif requested_status not in configured_statuses:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown board status"
            )
        if (agent_id or team_id or collaboration_group) and requested_status is None:
            payload["status"] = automatic_project_status(
                project,
                current_status=payload["status"],
                candidate_status="in_progress",
            )
        if payload["status"]:
            write_status_change(
                task_metadata,
                project=project,
                from_status="",
                to_status=payload["status"],
                trigger="create",
                by_user_id=user_id,
                automation_context=automation_context,
            )
        task_metadata = update_change_request_source(
            task_metadata, "issue", f"{values.title}\n{values.description}"
        )
        task_metadata = initialize_content_revision(task_metadata, user_id)
        item = LoopItem(
            id=f"{project.project_key}-{sequence}",
            cloud_project_id=project.id,
            sequence_number=sequence,
            created_by_user_id=user_id,
            metadata_json=task_metadata or None,
            **payload,
        )
        if tags:
            item.metadata_json = {**task_metadata, "tags": tags}
        if item.status == "completed":
            item.completed_at = self._now()
        db.add(item)
        db.flush()
        if collaboration_group is not None:
            from app.services.collaboration_group_execution import (
                dispatch_collaboration_group_assignment,
            )

            dispatch_collaboration_group_assignment(
                db,
                item=item,
                user_id=user_id,
                group=collaboration_group,
                runner_selection=runner_selection,
                automatic=bool((automation_context or {}).get("run_id")),
                automation_context=automation_context,
            )
        assignment_member: tuple[str, str] | None = None
        if agent_id:
            assignment_member = ("agent", str(agent_id))
        elif team_id:
            assignment_member = ("team", str(team_id))
        elif group_id:
            assignment_member = None
        elif item.assignee_user_id:
            assignment_member = ("user", str(item.assignee_user_id))
        if assignment_member is not None:
            from app.services.issue_assignments import issue_assignment_service

            if assignment_member[0] == "agent":
                issue_assignment_service.require_canonical_member(
                    db,
                    project=project,
                    member_type="agent",
                    member_id=assignment_member[1],
                )
            issue_assignment_service.record(
                db,
                project_id=project.id,
                issue_id=item.id,
                member_type=assignment_member[0],
                member_id=assignment_member[1],
                assigned_by_user_id=user_id,
                workflow_step=None,
                notify=values.notify_assignee,
                initial_assignment=True,
                trigger=(
                    "default"
                    if payload.get("assignee_user_id") == user_id
                    and values.assignee_user_id is None
                    else "automation" if automation_context is not None else "manual"
                ),
                automation_context=automation_context,
            )
        if agent_id:
            db.flush()
            agent = db.get(ProjectChatAgent, agent_id)
            if agent is not None:
                self._sync_execution_for_assignment(
                    db,
                    item=item,
                    user_id=user_id,
                    target_type="agent",
                    target_id=str(agent.id),
                    agent=agent,
                    team=None,
                    priority=item.priority,
                    automation_context=(
                        {
                            **(automation_context or {}),
                            "runner_selection": runner_selection,
                        }
                        if runner_selection is not None
                        else automation_context
                    ),
                    instruction=instruction,
                    cancel_existing=False,
                )
        elif team_id:
            db.flush()
            team = db.get(Kind, team_id)
            if team is not None:
                self._sync_execution_for_assignment(
                    db,
                    item=item,
                    user_id=user_id,
                    target_type="team",
                    target_id=str(team.id),
                    agent=None,
                    team=team,
                    priority=item.priority,
                    automation_context=automation_context,
                    cancel_existing=False,
                )
        from app.services.notification_target import board_notification_target
        from app.services.wework_notifications import notify_issue_participation

        assignee_notified = self._notify_updated_assignee(
            db,
            item=item,
            actor_user_id=user_id,
            target_user_id=item.assignee_user_id,
            previous_user_id=None,
            notify=values.notify_assignee,
        )
        if notify_creator and (
            not assignee_notified or item.assignee_user_id != user_id
        ):
            target = board_notification_target(db, project, item)
            notify_issue_participation(
                db, user_id=user_id, actor_user_id=user_id, target=target, created=True
            )
        db.flush()
        if commit:
            db.commit()
            db.refresh(item)
        return item

    def list(
        self,
        db: Session,
        cloud_project_id: int,
        user_id: int,
        *,
        assignee_type: str | None = None,
        assignee_id: str | None = None,
        execution_state: str | None = None,
        participating: bool = False,
    ) -> list[LoopItem]:
        access = require_cloud_project_role(db, cloud_project_id, user_id)
        return self.list_for_access(
            db,
            access,
            user_id,
            assignee_type=assignee_type,
            assignee_id=assignee_id,
            execution_state=execution_state,
            participating=participating,
        )

    def list_for_access(
        self,
        db: Session,
        access: CloudProjectAccess,
        user_id: int,
        *,
        assignee_type: str | None = None,
        assignee_id: str | None = None,
        execution_state: str | None = None,
        participating: bool = False,
    ) -> list[LoopItem]:
        self._require_local_task_provider(access.project)
        query = db.query(LoopItem).filter(
            LoopItem.cloud_project_id == access.project.id,
            loop_datetime_is_unset(LoopItem.deleted_at),
        )
        if not has_permission(access.role, BaseRole.Maintainer):
            query = query.filter(visible_item_filter(user_id, access.project))
        if participating:
            query = query.filter(participating_item_filter(user_id))
        if assignee_type == "user" and assignee_id:
            try:
                assignee_user_id = int(assignee_id)
            except ValueError as exc:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "User assignee id must be numeric",
                ) from exc
            query = query.filter(LoopItem.assignee_user_id == assignee_user_id)
        elif assignee_type == "agent" and assignee_id:
            query = query.filter(LoopItem.assignee_agent_id == assignee_id)
        elif assignee_type == "team" and assignee_id:
            try:
                assignee_team_id = int(assignee_id)
            except ValueError as exc:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Team assignee id must be numeric",
                ) from exc
            query = query.filter(LoopItem.assignee_team_id == assignee_team_id)
        if execution_state:
            from app.models.loop_item_execution import LoopItemExecution

            query = query.filter(
                LoopItem.id.in_(
                    select(LoopItemExecution.loop_item_id).where(
                        LoopItemExecution.status == execution_state
                    )
                )
            )
        return query.order_by(
            LoopItem.sort_order, LoopItem.updated_at.desc(), LoopItem.id
        ).all()

    def reorder(
        self,
        db: Session,
        cloud_project_id: int,
        user_id: int,
        values: LoopItemReorder,
    ) -> list[LoopItem]:
        """Persist sibling order, optionally restricted to a status lane."""

        access = self._require_internal_task_project(
            db, cloud_project_id, user_id, BaseRole.Developer
        )
        siblings = sibling_items(db, str(cloud_project_id), values.parent_id)
        visible_ids = None
        if not has_permission(access.role, BaseRole.Maintainer):
            visible_ids = {
                item_id
                for (item_id,) in db.query(LoopItem.id)
                .filter(
                    LoopItem.cloud_project_id == cloud_project_id,
                    loop_datetime_is_unset(LoopItem.deleted_at),
                    visible_item_filter(user_id, access.project),
                )
                .all()
            }
            if any(item_id not in visible_ids for item_id in values.item_ids):
                raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        lane = [
            item
            for item in siblings
            if (values.status is None or item.status == values.status)
            and (visible_ids is None or item.id in visible_ids)
        ]
        by_id = {item.id: item for item in lane}
        requested_ids = list(
            dict.fromkeys(item_id for item_id in values.item_ids if item_id in by_id)
        )
        if not requested_ids:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "TODO not found in lane"
            )
        # Lane members missing from the request (e.g. created concurrently)
        # keep their relative order at the end of the lane.
        ordered = [by_id[item_id] for item_id in requested_ids] + [
            item for item in lane if item.id not in requested_ids
        ]
        lane_ids = set(by_id)
        positions = iter(ordered)
        persist_sibling_order(
            [next(positions) if item.id in lane_ids else item for item in siblings]
        )
        db.commit()
        for item in ordered:
            db.refresh(item)
        return ordered

    def get(
        self, db: Session, item_id: str, user_id: int, *, allow_no_project: bool = False
    ) -> LoopItem:
        item = self._get_item_row(db, item_id)
        self._require_issue_access(db, item, user_id, allow_no_project=allow_no_project)
        return item

    def get_detail_values(
        self, db: Session, item_id: str, user_id: int, *, allow_no_project: bool
    ) -> dict[str, object]:
        item = self._get_item_row(db, item_id)
        if not item.cloud_project_id and not allow_no_project:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        access = (
            self._require_item_access(db, item, user_id)
            if item.cloud_project_id
            else None
        )
        related = (
            self._related_issue_rows(db, item)
            if access is not None
            and not any(
                source.get("kind") == "issue_invitation" for source in access.sources
            )
            else None
        )
        return self.detail_values(db, item, user_id, access, related=related)

    @staticmethod
    def _related_issue_rows(db: Session, item: LoopItem) -> list[LoopItem]:
        return (
            db.query(LoopItem)
            .filter(
                LoopItem.cloud_project_id == item.cloud_project_id,
                loop_datetime_is_unset(LoopItem.deleted_at),
                or_(LoopItem.parent_id == item.id, LoopItem.id == item.parent_id),
            )
            .order_by(LoopItem.created_at, LoopItem.id)
            .all()
        )

    def detail_values(
        self,
        db: Session,
        item: LoopItem,
        user_id: int,
        access: CloudProjectAccess | None = None,
        *,
        related: list[LoopItem] | None = None,
    ) -> dict[str, object]:
        context = (
            LoopItemReadContext.load(db, [item, *related], user_id, access)
            if related
            else None
        )
        values = self.response_values(db, item, user_id, access, read_context=context)
        if values["can_view_detail"]:
            if related is None:
                related = self._related_issue_rows(db, item)
            if related:
                context = context or LoopItemReadContext.load(
                    db, related, user_id, access
                )
                values["related_issues"] = [
                    self.response_values(
                        db, relation, user_id, access, read_context=context
                    )
                    for relation in related
                    if relation.id in context.visible_ids
                ]
        if not item.cloud_project_id:
            values["edit_context"] = self._unlinked_issue_edit_context(
                db, item, user_id
            )
        return values

    @staticmethod
    def _unlinked_issue_edit_context(
        db: Session, item: LoopItem, user_id: int
    ) -> dict[str, object]:
        invitations = (
            db.query(
                LoopItemCollaborator.user_id,
                LoopItemCollaborator.source,
                User.user_name,
            )
            .outerjoin(User, User.id == LoopItemCollaborator.user_id)
            .filter(
                LoopItemCollaborator.loop_item_id == item.id,
                LoopItemCollaborator.user_id > 0,
            )
            .order_by(LoopItemCollaborator.user_id)
        )
        metadata = item.metadata_json if isinstance(item.metadata_json, dict) else {}
        return {
            "participants": [
                {
                    "user_id": recipient,
                    "user_name": name,
                    "direct": source != "team_invitation",
                }
                for recipient, source, name in invitations
            ],
            "resources": metadata.get("resource_participants") or [],
            "archived": metadata.get("archived") is True,
            "has_shared_source": item.created_by_user_id == user_id
            and isinstance(metadata.get("share"), dict),
        }

    def list_comments(
        self, db: Session, item_id: str, user_id: int
    ) -> list[dict[str, object]]:
        self.get(db, item_id, user_id)
        comments = (
            db.query(LoopItemComment)
            .filter(
                LoopItemComment.loop_item_id == item_id,
                loop_datetime_is_unset(LoopItemComment.deleted_at),
            )
            .order_by(LoopItemComment.created_at.asc())
            .all()
        )
        comments = [
            comment
            for comment in comments
            if comment.description
            or not (
                isinstance(comment.metadata_json, dict)
                and comment.metadata_json.get("event_type") == "assignment"
            )
        ]
        author_ids = {
            comment.created_by_user_id
            for comment in comments
            if comment.created_by_user_id
        }
        authors = (
            {
                user.id: user.user_name
                for user in db.query(User).filter(User.id.in_(author_ids)).all()
            }
            if author_ids
            else {}
        )
        return [
            {
                "id": comment.id,
                "body": comment.description,
                "author": authors.get(comment.created_by_user_id, ""),
                "web_url": None,
                "created_at": comment.created_at,
                "updated_at": comment.updated_at,
            }
            for comment in comments
        ]

    def add_comment(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        body: str,
        *,
        commit: bool = True,
    ) -> dict[str, object]:
        # Use the same Issue-first lock order as assignment receipts and updates.
        item = self._get_item_row(db, item_id, for_update=True)
        self._require_item_access(db, item, user_id, action=IssueAction.COMMENT)
        comment = LoopItemComment(
            cloud_project_id=item.cloud_project_id,
            loop_item_id=item.id,
            description=body,
            created_by_user_id=user_id,
            updated_by_user_id=user_id,
            status="active",
        )
        db.add(comment)
        db.flush()
        metadata = update_change_request_source(
            item.metadata_json, f"comment:{comment.id}", body
        )
        badges_changed = metadata != item.metadata_json
        item.metadata_json = metadata
        if badges_changed:
            item.version += 1
        db.flush()
        if commit:
            db.commit()
        db.refresh(comment)
        if commit and badges_changed:
            from app.services.loop_item_events import publish_loop_item_changed

            publish_loop_item_changed(
                db, item=item, reason="badges", actor_user_id=user_id
            )
        author = db.get(User, user_id)
        return {
            "id": comment.id,
            "body": comment.description,
            "author": author.user_name if author else "",
            "web_url": None,
            "created_at": comment.created_at,
            "updated_at": comment.updated_at,
        }

    def list_attachments(
        self, db: Session, item_id: str, user_id: int, *, session: bool = False
    ) -> list[LoopItemAttachment]:
        self._attachment_issue(db, item_id, user_id, session=session)
        return (
            db.query(LoopItemAttachment)
            .filter(LoopItemAttachment.loop_item_id == item_id)
            .order_by(LoopItemAttachment.created_at.desc())
            .all()
        )

    def list_project_attachments(
        self, db: Session, cloud_project_id: int, user_id: int
    ) -> list[tuple[LoopItemAttachment, LoopItem]]:
        access = require_cloud_project_role(db, cloud_project_id, user_id)
        attachment = aliased(LoopItemAttachment)
        item = aliased(LoopItem)
        query = (
            db.query(attachment, item)
            .join(item, item.id == attachment.loop_item_id)
            .filter(
                item.cloud_project_id == str(cloud_project_id),
                loop_datetime_is_unset(item.deleted_at),
            )
            .order_by(attachment.created_at.desc(), item.sequence_number)
        )
        if access.project.task_provider == "local":
            if has_permission(access.role, BaseRole.Maintainer):
                return query.all()
            visible_ids = select(LoopItem.id).where(
                visible_item_filter(user_id, access.project)
            )
            return query.filter(item.id.in_(visible_ids)).all()

        from app.services.loop_items.external_provider import (
            external_loop_item_provider,
        )

        rows = query.all()
        visible_ids = {
            str(item["id"])
            for item in external_loop_item_provider.get_many(
                db,
                str(cloud_project_id),
                user_id,
                list({item.id for _, item in rows}),
            )
        }
        return [
            (attachment, item) for attachment, item in rows if item.id in visible_ids
        ]

    def add_attachment(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        display_name: str,
        content_type: str,
        source: BinaryIO,
        *,
        session: bool = False,
    ) -> LoopItemAttachment:
        item = self._attachment_issue(db, item_id, user_id, session=session, edit=True)
        project = (
            db.get(CloudProject, item.cloud_project_id)
            if item.cloud_project_id
            else None
        )

        return self._store_attachment(
            db,
            item,
            project,
            user_id,
            display_name,
            content_type,
            source,
            settings.DELIVERY_MAX_ASSET_SIZE_MB,
        )

    def import_context_attachments(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        context_ids: list[int],
    ) -> list[LoopItemAttachment]:
        """Copy uploaded conversation attachments into the task attachment store."""

        from app.services.context import context_service
        from app.services.context.context_service import NotFoundException

        item = self.get(db, item_id, user_id)
        self._require_item_access(db, item, user_id, action=IssueAction.EDIT_CONTENT)
        project = db.get(CloudProject, item.cloud_project_id)
        if project is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Cloud project not found")

        max_size_bytes = settings.DELIVERY_MAX_ASSET_SIZE_MB * 1024 * 1024
        context_payloads: dict[int, tuple[str, str, bytes]] = {}
        for context_id in context_ids:
            if context_id in context_payloads:
                continue
            try:
                context = context_service.get_context(db, context_id, user_id)
            except NotFoundException as exc:
                raise HTTPException(
                    status.HTTP_404_NOT_FOUND, "Attachment context not found"
                ) from exc
            if context.context_type != "attachment" or context.status != "ready":
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Attachment context is not ready",
                )
            binary_data = context_service.get_attachment_binary_data(db, context)
            if binary_data is None:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Attachment content is unavailable",
                )
            if len(binary_data) > max_size_bytes:
                raise HTTPException(
                    status.HTTP_413_CONTENT_TOO_LARGE,
                    "TODO attachment is too large",
                )
            context_payloads[context_id] = (
                context.original_filename[:255],
                context.mime_type or "application/octet-stream",
                binary_data,
            )

        requested_context_ids = set(context_payloads)
        db.query(LoopItem).filter(LoopItem.id == item.id).with_for_update().one()
        existing_attachments = self._attachments_by_source_context(
            db, item.id, requested_context_ids
        )
        pending_context_ids = requested_context_ids - existing_attachments.keys()
        if not pending_context_ids:
            return [existing_attachments[context_id] for context_id in context_payloads]

        prepared: list[tuple[LoopItemAttachment, bytes]] = []
        for context_id in context_payloads:
            if context_id not in pending_context_ids:
                continue
            display_name, content_type, binary_data = context_payloads[context_id]
            attachment_id = str(uuid.uuid4())
            prepared.append(
                (
                    LoopItemAttachment(
                        id=attachment_id,
                        loop_item_id=item.id,
                        display_name=display_name,
                        object_key=(
                            f"projects/{project.public_id}/loop-items/{item.id}/"
                            f"attachments/{attachment_id}"
                        ),
                        content_type=content_type,
                        size_bytes=len(binary_data),
                        sha256=hashlib.sha256(binary_data).hexdigest(),
                        created_by_user_id=user_id,
                        metadata_json={"source_context_id": context_id},
                    ),
                    binary_data,
                )
            )

        written: list[str] = []
        try:
            for attachment, binary_data in prepared:
                delivery_storage.put_stream(
                    attachment.object_key,
                    io.BytesIO(binary_data),
                    attachment.size_bytes,
                    attachment.content_type,
                )
                written.append(attachment.object_key)
            imported = [attachment for attachment, _ in prepared]
            db.add_all(imported)
            db.commit()
        except DeliveryStorageUnavailableError as exc:
            db.rollback()
            self._cleanup_attachment_objects(written)
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "Delivery object storage is unavailable",
            ) from exc
        except Exception:
            db.rollback()
            self._cleanup_attachment_objects(written)
            raise

        for attachment in imported:
            db.refresh(attachment)
        existing_attachments.update(
            {
                attachment.metadata_json["source_context_id"]: attachment
                for attachment in imported
            }
        )
        return [existing_attachments[context_id] for context_id in context_payloads]

    @staticmethod
    def _attachments_by_source_context(
        db: Session,
        item_id: str,
        context_ids: set[int],
    ) -> dict[int, LoopItemAttachment]:
        if not context_ids:
            return {}
        rows = (
            db.query(LoopItemAttachment)
            .filter(LoopItemAttachment.loop_item_id == item_id)
            .all()
        )
        existing: dict[int, LoopItemAttachment] = {}
        for attachment in rows:
            metadata = attachment.metadata_json
            value = (
                metadata.get("source_context_id")
                if isinstance(metadata, dict)
                else None
            )
            if value is not None and int(value) in context_ids:
                existing[int(value)] = attachment
        return existing

    @staticmethod
    def _cleanup_attachment_objects(object_keys: list[str]) -> None:
        for object_key in object_keys:
            try:
                delivery_storage.remove_objects([object_key])
            except Exception:
                logger.exception(
                    "Failed to clean up imported attachment object %s",
                    object_key,
                )

    def has_attachment(self, db: Session, item_id: str, display_name: str) -> bool:
        return (
            db.query(LoopItemAttachment)
            .filter(
                LoopItemAttachment.loop_item_id == item_id,
                LoopItemAttachment.display_name == display_name,
            )
            .first()
            is not None
        )

    def add_feedback_attachment(
        self,
        db: Session,
        item: LoopItem,
        user_id: int,
        display_name: str,
        content_type: str,
        source: BinaryIO,
        *,
        before_commit: Callable[[], None],
    ) -> LoopItemAttachment:
        metadata = item.metadata_json if isinstance(item.metadata_json, dict) else {}
        if item.created_by_user_id != user_id or not metadata.get("feedback_report_id"):
            raise HTTPException(
                status.HTTP_403_FORBIDDEN, "Invalid feedback attachment"
            )
        project = db.get(CloudProject, item.cloud_project_id)
        if project is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Cloud project not found")
        return self._store_attachment(
            db,
            item,
            project,
            user_id,
            display_name,
            content_type,
            source,
            settings.WEWORK_FEEDBACK_MAX_BUNDLE_SIZE_MB,
            before_commit=before_commit,
        )

    @staticmethod
    def _store_attachment(
        db: Session,
        item: LoopItem,
        project: CloudProject | None,
        user_id: int,
        display_name: str,
        content_type: str,
        source: BinaryIO,
        max_size_mb: int,
        metadata: dict[str, Any] | None = None,
        *,
        before_commit: Callable[[], None] | None = None,
    ) -> LoopItemAttachment:

        attachment_id = str(uuid.uuid4())
        prefix = f"projects/{project.public_id}/" if project else ""
        item_id = item.id
        object_key = f"{prefix}loop-items/{item_id}/attachments/{attachment_id}"
        if before_commit is not None:
            # Feedback has finished reading permissions and the storage target.
            db.commit()
        digest = hashlib.sha256()
        length = 0
        with tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024) as staged:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
                staged.write(chunk)
                length += len(chunk)
                if length > max_size_mb * 1024 * 1024:
                    raise HTTPException(
                        status.HTTP_413_CONTENT_TOO_LARGE,
                        "TODO attachment is too large",
                    )
            staged.seek(0)
            try:
                delivery_storage.put_stream(object_key, staged, length, content_type)
            except DeliveryStorageUnavailableError as exc:
                db.rollback()
                raise HTTPException(
                    status.HTTP_503_SERVICE_UNAVAILABLE,
                    "Delivery object storage is unavailable",
                ) from exc

        attachment = LoopItemAttachment(
            id=attachment_id,
            loop_item_id=item_id,
            display_name=display_name[:255],
            object_key=object_key,
            content_type=content_type,
            size_bytes=length,
            sha256=digest.hexdigest(),
            created_by_user_id=user_id,
            metadata_json=metadata,
        )
        try:
            if before_commit is not None:
                before_commit()
            db.add(attachment)
            db.commit()
        except Exception:
            db.rollback()
            delivery_storage.remove_objects([object_key])
            raise
        db.refresh(attachment)
        return attachment

    def attachment_access_url(
        self, db: Session, attachment_id: str, user_id: int
    ) -> str:
        attachment = self._get_attachment(db, attachment_id, user_id)
        return delivery_storage.download_url(attachment.object_key)

    def attachment_content(
        self, db: Session, attachment_id: str, user_id: int, *, session: bool = False
    ) -> tuple[bytes, str, str]:
        attachment = self._get_attachment(db, attachment_id, user_id, session=session)
        return (
            delivery_storage.get_bytes(attachment.object_key),
            attachment.content_type or "application/octet-stream",
            attachment.display_name,
        )

    def require_attachment_access(
        self, db: Session, attachment_id: str, user_id: int, *, session: bool = False
    ) -> None:
        self._get_attachment(db, attachment_id, user_id, session=session)

    def delete_attachment(
        self, db: Session, attachment_id: str, user_id: int, *, session: bool = False
    ) -> None:
        attachment = self._get_attachment(
            db, attachment_id, user_id, session=session, edit=True
        )
        delivery_storage.remove_objects([attachment.object_key])
        db.delete(attachment)
        db.commit()

    def _get_attachment(
        self,
        db: Session,
        attachment_id: str,
        user_id: int,
        *,
        session: bool = False,
        edit: bool = False,
    ) -> LoopItemAttachment:
        attachment = db.get(LoopItemAttachment, attachment_id)
        if attachment is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO attachment not found")
        self._attachment_issue(
            db, attachment.loop_item_id, user_id, session=session, edit=edit
        )
        return attachment

    def _attachment_issue(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        *,
        session: bool,
        edit: bool = False,
    ) -> LoopItem:
        item = self._get_item_row(db, item_id)
        if session and not item.cloud_project_id:
            item = self._get_item_row(db, item_id, for_update=True)
        self._require_issue_access(
            db,
            item,
            user_id,
            action=IssueAction.EDIT_CONTENT if edit else None,
            allow_no_project=session,
        )
        return item

    @trace_sync("loop_items.update", tracer_name="backend")
    def update(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        values: LoopItemUpdate,
        *,
        commit: bool = True,
        emit_status_event: bool = True,
        automation_context: dict[str, Any] | None = None,
    ) -> LoopItem:
        item = self._get_item_row(db, item_id, for_update=True)
        if values.redeliver:
            if not item.cloud_project_id:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Redelivery requires a project Issue",
                )
            return self.assign(
                db,
                project_id=int(item.cloud_project_id),
                item_id=item_id,
                user_id=user_id,
                values=LoopItemAssign(
                    version=values.version,
                    assignee_type="user",
                    assignee_id=str(values.assignee_user_id),
                    redeliver=True,
                ),
                automation_context=automation_context,
                commit=commit,
            )
        position_order = None
        if values.position is not None:
            self._require_internal_task_project(
                db, int(item.cloud_project_id), user_id, BaseRole.Developer
            )
            if values.position.before_item_id is not None:
                self.get(db, values.position.before_item_id, user_id)
            position_order = position_siblings(
                db,
                item,
                (
                    values.parent_id
                    if "parent_id" in values.model_fields_set
                    else item.parent_id
                ),
                values.position,
            )
        if "security_level" in values.model_fields_set:
            require_cloud_project_role(
                db, int(item.cloud_project_id), user_id, BaseRole.Maintainer
            )
        assignee_fields = {
            "assignee_user_id",
            "assignee_agent_id",
            "assignee_team_id",
        }
        assignee_changed = bool(assignee_fields & values.model_fields_set)
        group_changed = "assignee_group_id" in values.model_fields_set
        access = self._require_item_access(db, item, user_id)
        for action in issue_update_actions(values.model_fields_set) or [
            IssueAction.EDIT_CONTENT
        ]:
            require_issue_action(
                access,
                action=action,
                issue_creator_user_id=item.created_by_user_id,
                user_id=user_id,
            )
        if (
            {"execution_config", "workflow"} & values.model_fields_set
            or values.assignee_agent_id
            or values.assignee_team_id
            or values.assignee_group_id
        ):
            require_issue_action(
                access,
                action=IssueAction.EXECUTE,
                issue_creator_user_id=item.created_by_user_id,
                user_id=user_id,
            )
        if item.version != values.version:
            raise self._issue_version_conflict()
        if "archived" in values.model_fields_set:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Use project archive actions"
            )
        updates = values.model_dump(
            exclude={
                "version",
                "automation_rule_id",
                "notify_assignee",
                "redeliver",
                "runner_selection",
                "assignee_group_id",
                "security_level",
                "position",
            },
            exclude_unset=True,
        )
        collaboration_group: dict[str, Any] | None = None
        meaningful_change = group_changed or any(
            field in values.model_fields_set
            and (
                field in {"tags", "workflow"}
                or getattr(item, field, None) != getattr(values, field)
            )
            for field in (
                "title",
                "description",
                "status",
                "assignee_user_id",
                "assignee_agent_id",
                "assignee_team_id",
                "priority",
                "start_at",
                "due_at",
                "parent_id",
                "tags",
                "milestone_id",
                "workflow",
                "security_level",
            )
        )
        if "assignee_agent_id" in values.model_fields_set:
            updates["assignee_agent_id"] = values.assignee_agent_id or ""
        if "assignee_team_id" in values.model_fields_set:
            team_id = values.assignee_team_id
            if team_id:
                runnable_wegent_team(
                    db, user_id, team_id, project_id=item.cloud_project_id
                )
                updates["assignee_user_id"] = None
                updates["assignee_agent_id"] = ""
        elif "assignee_agent_id" in values.model_fields_set:
            agent_id = values.assignee_agent_id
            if agent_id:
                agent = db.get(ProjectChatAgent, agent_id)
                if (
                    agent is None
                    or agent.cloud_project_id != item.cloud_project_id
                    or agent.status != "active"
                ):
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_ENTITY,
                        "AI assignee is not active in this project",
                    )
                from app.services.collaboration_permissions import (
                    collaboration_permission_service,
                )

                collaboration_permission_service.require_project_agent(
                    db, item.cloud_project_id, agent.id
                )
                updates["assignee_user_id"] = None
                updates["assignee_team_id"] = None
        elif "assignee_user_id" in values.model_fields_set and values.assignee_user_id:
            updates["assignee_agent_id"] = ""
            updates["assignee_team_id"] = None
        if "parent_id" in values.model_fields_set:
            self._validate_parent_change(db, item, values.parent_id)
        effective_start_at = (
            values.start_at if "start_at" in values.model_fields_set else item.start_at
        )
        effective_due_at = (
            values.due_at if "due_at" in values.model_fields_set else item.due_at
        )
        if (
            not loop_datetime_value_is_unset(effective_start_at)
            and not loop_datetime_value_is_unset(effective_due_at)
            and normalize_schedule_datetime(effective_start_at)
            > normalize_schedule_datetime(effective_due_at)
        ):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "start_at cannot be after due_at",
            )
        if (
            "tags" in values.model_fields_set
            or "milestone_id" in values.model_fields_set
            or "workflow" in values.model_fields_set
            or "execution_config" in values.model_fields_set
            or "security_level" in values.model_fields_set
        ):
            # Tags live inside the metadata JSON column; merge so other
            # metadata keys survive the update.
            metadata = dict(item.metadata_json or {})
            if "milestone_id" in values.model_fields_set:
                require_milestone(db, item.cloud_project_id, values.milestone_id)
                updates.pop("milestone_id")
                if values.milestone_id is None:
                    metadata.pop("milestone_id", None)
                else:
                    metadata["milestone_id"] = values.milestone_id
            if "tags" in values.model_fields_set:
                metadata["tags"] = updates.pop("tags") or []
            if "security_level" in values.model_fields_set:
                metadata["security_level"] = values.security_level
            if "workflow" in values.model_fields_set:
                workflow = values.workflow
                metadata["workflow"] = (
                    workflow.model_dump(mode="json") if workflow is not None else None
                )
                updates.pop("workflow", None)
            if "execution_config" in values.model_fields_set:
                execution_config = values.execution_config
                metadata["execution_config"] = (
                    execution_config.model_dump(mode="json")
                    if execution_config is not None
                    else None
                )
                updates.pop("execution_config", None)
            updates["metadata_json"] = metadata
        cancelled_runs: list = []
        if group_changed:
            from app.services.workspaces.service import workspace_service

            if values.assignee_group_id:
                collaboration_group = next(
                    (
                        entry
                        for entry in workspace_service.list_project_collaboration_groups(
                            db, int(str(item.cloud_project_id)), user_id
                        )
                        if str(entry["id"]) == values.assignee_group_id
                    ),
                    None,
                )
                if collaboration_group is None:
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_ENTITY,
                        "Team is not in this project",
                    )
            metadata = dict(updates.get("metadata_json") or item.metadata_json or {})
            metadata["collaboration_group"] = (
                {
                    "id": str(collaboration_group["id"]),
                    "name": collaboration_group["name"],
                }
                if collaboration_group
                else None
            )
            previous_group = (item.metadata_json or {}).get("collaboration_group")
            previous_group_id = (
                str(previous_group.get("id") or "")
                if isinstance(previous_group, dict)
                else ""
            )
            if collaboration_group:
                from app.services.collaboration_group_execution import (
                    new_assignment_key,
                )

                if previous_group_id != str(collaboration_group["id"]):
                    metadata["collaboration_group_assignment_key"] = (
                        new_assignment_key()
                    )
            else:
                metadata.pop("collaboration_group_assignment_key", None)
            self.record_assignment_change(
                metadata,
                user_id,
                "group" if collaboration_group else None,
                str(collaboration_group["id"]) if collaboration_group else None,
                collaboration_group["name"] if collaboration_group else None,
                automation_context=automation_context,
            )
            updates["metadata_json"] = metadata
            if collaboration_group:
                updates.update(
                    assignee_user_id=None,
                    assignee_agent_id="",
                    assignee_team_id=None,
                )
                if "status" not in values.model_fields_set:
                    project = db.get(CloudProject, item.cloud_project_id)
                    if project is None:
                        raise HTTPException(
                            status.HTTP_404_NOT_FOUND, "Cloud project not found"
                        )
                    self._start_robot_assignment(
                        project=project,
                        item=item,
                        user_id=user_id,
                        metadata=metadata,
                        updates=updates,
                        trigger="collaboration_group_assignment",
                        automation_context=automation_context,
                    )
        if assignee_changed:
            # Legacy assignment path: record the chain and derive the queue
            # state on the task itself so every queue view stays a projection
            # of assigned-but-not-completed tasks instead of a stored entity.
            metadata = dict(item.metadata_json or {})
            if isinstance(updates.get("metadata_json"), dict):
                metadata = dict(updates["metadata_json"])
            metadata.pop("collaboration_group", None)
            if updates.get("assignee_team_id"):
                target_type = "team"
                target_id = str(updates["assignee_team_id"])
            elif updates.get("assignee_agent_id"):
                target_type = "agent"
                target_id = str(updates["assignee_agent_id"])
            else:
                target_type = "user"
                target_id = (
                    str(updates["assignee_user_id"])
                    if updates.get("assignee_user_id")
                    else None
                )
            if target_id is None:
                if (
                    "assignee_user_id" in values.model_fields_set
                    and values.assignee_user_id is None
                    and item.assignee_user_id is not None
                ):
                    from app.services.issue_assignments import issue_assignment_service

                    issue_assignment_service.clear_direct_humans(
                        db, item=item, user_id=user_id
                    )
                self.record_assignment_change(
                    metadata,
                    user_id,
                    None,
                    None,
                    None,
                    automation_context=automation_context,
                )
            elif target_type == "agent":
                agent = db.get(ProjectChatAgent, target_id)
                self.record_assignment_change(
                    metadata,
                    user_id,
                    "agent",
                    target_id,
                    agent.title or agent.name if agent is not None else None,
                    automation_context=automation_context,
                )
            elif target_type == "team":
                team = db.get(Kind, int(target_id))
                self.record_assignment_change(
                    metadata,
                    user_id,
                    "team",
                    target_id,
                    team.name if team is not None else None,
                    automation_context=automation_context,
                )
            else:
                self.record_assignment_change(
                    metadata,
                    user_id,
                    "user",
                    target_id,
                    None,
                    automation_context=automation_context,
                )
            updates["metadata_json"] = metadata
            assignment_created = False
            if target_id is not None:
                from app.services.issue_assignments import issue_assignment_service

                project = db.get(CloudProject, item.cloud_project_id)
                if project is None:
                    raise HTTPException(
                        status.HTTP_404_NOT_FOUND, "Cloud project not found"
                    )
                _, assignment_created = issue_assignment_service.record(
                    db,
                    project_id=project.id,
                    issue_id=item.id,
                    member_type=target_type,
                    member_id=target_id,
                    assigned_by_user_id=user_id,
                    workflow_step=None,
                    notify=values.notify_assignee,
                    trigger="manual",
                    automation_context=automation_context,
                )
            if assignment_created:
                if target_type in {"agent", "team"} and (
                    "status" not in values.model_fields_set
                ):
                    self._start_robot_assignment(
                        project=project,
                        item=item,
                        user_id=user_id,
                        metadata=metadata,
                        updates=updates,
                        automation_context=automation_context,
                    )
                cancelled_runs, _ = self._sync_execution_for_assignment(
                    db,
                    item=item,
                    user_id=user_id,
                    target_type=target_type,
                    target_id=target_id,
                    agent=(
                        db.get(ProjectChatAgent, target_id)
                        if target_type == "agent"
                        else None
                    ),
                    team=(
                        db.get(Kind, int(target_id))
                        if target_type == "team" and target_id is not None
                        else None
                    ),
                    priority=item.priority,
                    cancel_existing=False,
                )
        next_status = updates.get("status")
        if "status" in values.model_fields_set and next_status is not None:
            project = db.get(CloudProject, item.cloud_project_id)
            if project is None or next_status not in self._project_status_ids(project):
                if next_status != "":
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown board status"
                    )
        if "status" in values.model_fields_set and updates.get("status") != item.status:
            project = db.get(CloudProject, item.cloud_project_id)
            if project is not None:
                self._record_issue_status_change(
                    item, updates, user_id, project, automation_context
                )
        previous_status = item.status
        status_changed = bool(next_status and next_status != previous_status)
        if status_changed:
            updates["completed_at"] = (
                self._now() if next_status == "completed" else None
            )
            # Reset the manual lane position so the TODO lands at the top of
            # its new lane instead of an arbitrary stale position.
            if position_order is None:
                updates["sort_order"] = 0
        if not assignee_changed or assignment_created:
            self._notify_updated_assignee(
                db,
                item=item,
                actor_user_id=user_id,
                target_user_id=updates.get("assignee_user_id"),
                previous_user_id=item.assignee_user_id,
                notify=values.notify_assignee,
            )
        self._write_issue_fields(
            db,
            item,
            values.version,
            updates,
            user_id=user_id,
            meaningful_change=meaningful_change,
        )
        if status_changed:
            from app.services.workspace_cleanup_intents import sync_issue_status

            sync_issue_status(
                db,
                item=item,
                previous_status=previous_status,
                next_status=next_status,
                next_version=values.version + 1,
                completed_at=updates.get("completed_at"),
            )
        if collaboration_group is not None:
            db.flush()
            db.refresh(item)
            from app.services.collaboration_group_execution import (
                dispatch_collaboration_group_assignment,
            )

            dispatch_collaboration_group_assignment(
                db,
                item=item,
                user_id=user_id,
                group=collaboration_group,
                runner_selection=(
                    values.runner_selection.model_dump(exclude_none=True)
                    if values.runner_selection is not None
                    else (automation_context or {}).get("runner_selection")
                ),
                automatic=bool((automation_context or {}).get("run_id")),
                automation_context=automation_context,
            )
        if position_order is not None:
            persist_sibling_order(position_order, updated_item_id=item.id)
        if status_changed and emit_status_event:
            from app.services.project_internal_events import queue_issue_status_changed

            db.refresh(item)
            queue_issue_status_changed(
                db,
                item=item,
                previous_status=previous_status,
                actor_user_id=user_id,
                automation_run_id=(automation_context or {}).get("run_id"),
            )
        db.flush()
        if commit:
            db.commit()
        db.refresh(item)
        if cancelled_runs:
            from app.services.loop_item_executions.cancellation import (
                request_execution_cancellations,
            )

            request_execution_cancellations(cancelled_runs)
        return item

    def update_unlinked_issue(
        self, db: Session, item_id: str, user_id: int, values: LoopItemUpdate
    ) -> tuple[LoopItem, set[int]]:
        item = self._get_item_row(db, item_id, for_update=True)
        self._require_issue_access(db, item, user_id, allow_no_project=True)
        if item.cloud_project_id or item.version != values.version:
            raise self._issue_version_conflict()
        if values.redeliver:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Redelivery requires a project Issue",
            )
        assignee_fields = {
            "assignee_user_id",
            "assignee_agent_id",
            "assignee_group_id",
            "assignee_team_id",
        }
        if (
            values.model_fields_set
            - assignee_fields
            - {
                "version",
                "title",
                "description",
                "priority",
                "due_at",
                "status",
                "notify_assignee",
                "redeliver",
                "archived",
            }
        ):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Unsupported Issue fields"
            )
        updates = values.model_dump(
            exclude={
                "version",
                "notify_assignee",
                "redeliver",
                "archived",
                *assignee_fields,
            },
            exclude_unset=True,
        )
        for field in ("title", "description", "priority", "status"):
            if updates.get(field) is None:
                updates.pop(field, None)
        if "title" in updates:
            updates["title"] = updates["title"].strip()
            if not updates["title"]:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY, "Title is required"
                )
        if updates.get("priority") == "none":
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Invalid Issue priority"
            )
        if "status" in updates and updates["status"] not in UNLINKED_ISSUE_STATUSES:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown Issue status"
            )
        if "due_at" in updates:
            metadata = dict(item.metadata_json or {})
            metadata.pop("due_at", None)
            if values.due_at is not None:
                day = values.due_at.date()
                if day.year < 1000 or day.isoformat() == "1970-01-01":
                    metadata["due_at"] = day.isoformat()
                    updates["due_at"] = None
                else:
                    updates["due_at"] = datetime.fromisoformat(day.isoformat())
            updates["metadata_json"] = metadata
        archive_changed = "archived" in values.model_fields_set and values.archived != (
            (item.metadata_json or {}).get("archived") is True
        )
        if archive_changed:
            metadata = dict(updates.get("metadata_json", item.metadata_json) or {})
            metadata["archived"] = values.archived
            updates["metadata_json"] = metadata
        status_changed = "status" in updates and updates["status"] != item.status
        if status_changed:
            self._record_issue_status_change(item, updates, user_id, None)
            updates["completed_at"] = (
                self._now() if updates["status"] == "completed" else None
            )
        if values.model_fields_set & assignee_fields:
            self._update_unlinked_assignee(db, item, updates, user_id, values)
        old_assignee = item.assignee_user_id or None
        new_assignee = updates.get("assignee_user_id", old_assignee)
        affected = (
            {assignee for assignee in (old_assignee, new_assignee) if assignee}
            if status_changed or archive_changed or old_assignee != new_assignee
            else set()
        )
        self._write_issue_fields(
            db,
            item,
            values.version,
            updates,
            user_id=user_id,
            meaningful_change=any(
                getattr(item, field) != value for field, value in updates.items()
            ),
        )
        db.commit()
        db.refresh(item)
        return item, affected

    def _update_unlinked_assignee(
        self,
        db: Session,
        item: LoopItem,
        updates: dict[str, Any],
        actor: int,
        values: LoopItemUpdate,
    ) -> None:
        from app.services.issue_assignments import issue_assignment_service

        metadata = dict(updates.get("metadata_json", item.metadata_json) or {})
        human = values.assignee_user_id
        resource, resource_name = self._unlinked_assignee_resource(metadata, values)
        human_name = None
        if human is not None:
            human_name = require_active_issue_user(db, human).user_name
            if human != item.created_by_user_id:
                invited = (
                    db.query(LoopItemCollaborator.id)
                    .filter(
                        LoopItemCollaborator.loop_item_id == item.id,
                        LoopItemCollaborator.user_id == human,
                        LoopItemCollaborator.source.is_distinct_from("team_invitation"),
                    )
                    .first()
                )
                if invited is None:
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_ENTITY,
                        "Invite the assignee before assigning",
                    )
        human_changed = human != (item.assignee_user_id or None)
        if human_changed:
            self._retire_unlinked_assignment(db, item, metadata)
            if human is None:
                issue_assignment_service.clear_direct_humans(
                    db, item=item, user_id=actor
                )
            else:
                notify = (
                    values.notify_assignee
                    and human != actor
                    and not metadata.get("archived")
                    and updates.get("status", item.status) != "completed"
                )
                event, created = issue_assignment_service.record(
                    db,
                    project_id=None,
                    issue_id=item.id,
                    member_type="human",
                    member_id=str(human),
                    assigned_by_user_id=actor,
                    workflow_step=None,
                    notify=notify,
                    trigger="manual",
                )
                metadata["assignment_id"] = event.id
                metadata["assigned_at"] = datetime.now(timezone.utc).isoformat()
                if notify and created:
                    from app.services.project_chat.stand_in_events import (
                        enqueue_issue_wakeup,
                    )

                    enqueue_issue_wakeup(
                        db,
                        user_id=human,
                        payload={"assignmentId": event.id, "personalIssueId": item.id},
                    )
        if human_changed or resource != metadata.get("assignee_resource"):
            target_type = "user" if human else None
            target_id = str(human) if human else None
            target_name = human_name
            if resource is not None:
                target_type = str(resource["kind"])
                target_id = str(resource["id"])
                target_name = resource_name
            self.record_assignment_change(
                metadata, actor, target_type, target_id, target_name
            )
        metadata["assignee_resource"] = resource
        updates.update(assignee_user_id=human, metadata_json=metadata)

    @staticmethod
    def _unlinked_assignee_resource(
        metadata: dict[str, Any], values: LoopItemUpdate
    ) -> tuple[dict[str, object] | None, str | None]:
        if values.assignee_team_id is not None:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Invalid Issue assignee"
            )
        kind = "group" if values.assignee_group_id is not None else "agent"
        candidate = (
            values.assignee_group_id if kind == "group" else values.assignee_agent_id
        )
        if candidate is None:
            return None, None
        try:
            resource = {"kind": kind, "id": int(candidate)}
        except ValueError as error:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Invalid Issue assignee"
            ) from error
        for invited in metadata.get("resource_participants") or []:
            if (
                isinstance(invited, dict)
                and invited.get("kind") == kind
                and invited.get("id") == resource["id"]
            ):
                name = invited.get("name")
                return resource, name if isinstance(name, str) else None
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "Invite the resource before assigning",
        )

    def _retire_unlinked_assignment(
        self, db: Session, item: LoopItem, metadata: dict[str, Any]
    ) -> None:
        assignment = metadata.pop("assignment_id", None)
        metadata.pop("assigned_at", None)
        metadata.pop("assistant_binding", None)
        if assignment:
            binding_id = hashlib.sha256(
                f"issue-stand-in:{item.id}:{assignment}".encode()
            ).hexdigest()
            db.query(LoopItemTaskBinding).filter(
                LoopItemTaskBinding.id == binding_id,
                LoopItemTaskBinding.loop_item_id == item.id,
                loop_datetime_is_unset(LoopItemTaskBinding.deleted_at),
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
            ).update({"unlinked_at": self._now()})

    @staticmethod
    def _record_issue_status_change(
        item: LoopItem,
        updates: dict[str, Any],
        user_id: int,
        project: CloudProject | None,
        automation_context: dict[str, Any] | None = None,
    ) -> None:
        metadata = updates.get("metadata_json")
        if not isinstance(metadata, dict):
            metadata = dict(item.metadata_json or {})
        write_status_change(
            metadata,
            project=project,
            from_status=item.status,
            to_status=updates["status"] or "",
            trigger="user_update",
            by_user_id=user_id,
            automation_context=automation_context,
        )
        updates["metadata_json"] = metadata

    @staticmethod
    def _issue_version_conflict() -> HTTPException:
        return HTTPException(
            status.HTTP_409_CONFLICT,
            {"code": "version_conflict", "message": "TODO changed"},
        )

    def _write_issue_fields(
        self,
        db: Session,
        item: LoopItem,
        version: int,
        updates: dict[str, Any],
        *,
        user_id: int,
        meaningful_change: bool,
    ) -> None:
        if meaningful_change:
            metadata = updates.get("metadata_json")
            if not isinstance(metadata, dict):
                metadata = dict(item.metadata_json or {})
            updates["metadata_json"] = advance_content_revision(
                metadata, actor_user_id=user_id
            )
        if "title" in updates or "description" in updates:
            updates["metadata_json"] = update_change_request_source(
                updates.get("metadata_json", item.metadata_json),
                "issue",
                f"{updates.get('title', item.title)}\n{updates.get('description', item.description)}",
            )
        updates = adapt_loop_node_values_for_dialect(
            updates,
            db.get_bind().dialect.name,
            loop_node_non_nullable_attributes(db.connection()),
        )
        updated = (
            db.query(LoopItem)
            .filter(LoopItem.id == item.id, LoopItem.version == version)
            .update({**updates, "version": LoopItem.version + 1})
        )
        if updated != 1:
            db.rollback()
            raise self._issue_version_conflict()

    def mark_read(
        self,
        db: Session,
        item_id: str,
        user_id: int,
        activity_sequence: int | None = None,
        observed_content_revision: int | None = None,
    ) -> tuple[LoopItem, int]:
        item = self.get(db, item_id, user_id)
        mark_loop_item_read(
            db,
            item_id=item.id,
            user_id=user_id,
            activity_sequence=activity_sequence,
            observed_content_revision=observed_content_revision,
        )
        from app.services.wework_notifications import mark_issue_notifications_read

        db.expire(item)
        db.refresh(item)
        notifications_marked_read = 0
        if not is_unread(item.metadata_json, user_id) and (
            observed_content_revision is None
            or observed_content_revision >= content_revision(item.metadata_json)
        ):
            notifications_marked_read = mark_issue_notifications_read(
                db, item_id=item.id, user_id=user_id
            )
        db.commit()
        db.expire(item)
        db.refresh(item)
        return item, notifications_marked_read

    def _notify_updated_assignee(
        self,
        db: Session,
        *,
        item: LoopItem,
        actor_user_id: int,
        target_user_id: int | None,
        previous_user_id: int | None,
        notify: bool,
    ) -> bool:
        if not target_user_id or target_user_id == previous_user_id:
            return False
        from app.services.issue_assignments import issue_assignment_service

        assignment = issue_assignment_service.active(
            db,
            issue_id=item.id,
            member_type="human",
            member_id=str(target_user_id),
            workflow_step=None,
        )
        is_implicit_creator_assignment = (
            target_user_id == actor_user_id
            and assignment is not None
            and assignment.metadata.get("trigger") == "default"
        )
        project = db.get(CloudProject, str(item.cloud_project_id))
        human = require_active_issue_user(db, target_user_id)
        if not notify:
            logger.info(
                "Stand-in Issue wakeup suppressed reason=notify_assignee_false "
                "issue_id=%s project_id=%s user_id=%s assignment_id=%s",
                item.id,
                item.cloud_project_id,
                target_user_id,
                assignment.id if assignment else None,
            )
            return False
        from app.services.collaboration_human_assignments import (
            notify_direct_human_assignment,
        )

        if assignment is None:
            raise RuntimeError("Direct human assignment notification has no assignment")
        if is_implicit_creator_assignment:
            return False
        notify_direct_human_assignment(
            db,
            project=project,
            issue=item,
            human=human,
            actor_user_id=actor_user_id,
            assignment_id=assignment.id,
        )
        return True

    def assign(
        self,
        db: Session,
        *,
        project_id: int,
        item_id: str,
        user_id: int,
        values: LoopItemAssign,
        automation_context: dict[str, Any] | None = None,
        instruction: str | None = None,
        on_agent_enqueued: Callable[[Session], None] | None = None,
        assignment_comment_id: str | None = None,
        creation_snapshot: dict[str, Any] | None = None,
        commit: bool = True,
    ) -> LoopItem:
        """Assign a task to an active person, project robot, or Wegent Team.

        The task itself records who assigned it to whom (the chain) and the
        derived execution state. There is no separate queue storage: a task
        assigned to someone and not completed is simply part of that target's
        queue.
        """

        item = self._get_item_row(db, item_id, for_update=True)
        access = self._require_item_access(db, item, user_id)
        project = access.project
        self._require_local_task_provider(project)
        if item.cloud_project_id != str(project_id):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        position_order = None
        if values.position is not None:
            self._require_internal_task_project(
                db, project_id, user_id, BaseRole.Developer
            )
            if values.position.before_item_id is not None:
                self.get(db, values.position.before_item_id, user_id)
            position_order = position_siblings(
                db, item, item.parent_id, values.position
            )
        require_issue_action(
            access,
            action=IssueAction.ASSIGN,
            issue_creator_user_id=item.created_by_user_id,
            user_id=user_id,
        )
        if values.assignee_type != "user":
            require_issue_action(
                access,
                action=IssueAction.EXECUTE,
                issue_creator_user_id=item.created_by_user_id,
                user_id=user_id,
            )
        if creation_snapshot is not None:
            require_creation_assignment(item, creation_snapshot)
        if item.version != values.version:
            if creation_snapshot is None:
                raise self._issue_version_conflict()
            # Group assignment delegates to update(), which checks this version.
            values = values.model_copy(update={"version": item.version})
        previous_assignee_user_id = item.assignee_user_id
        automation_run_requested = bool((automation_context or {}).get("run_id"))
        metadata = dict(item.metadata_json or {})
        assignment_created = False
        agent_enqueued = False
        if values.assignee_type == "agent":
            agent = db.get(ProjectChatAgent, values.assignee_id)
            if (
                agent is None
                or agent.cloud_project_id != str(project_id)
                or agent.status != "active"
            ):
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Robot is not active in this project",
                )
            from app.services.issue_assignments import issue_assignment_service

            issue_assignment_service.require_canonical_member(
                db,
                project=project,
                member_type="agent",
                member_id=agent.id,
            )
            _, assignment_created = issue_assignment_service.record(
                db,
                project_id=project.id,
                issue_id=item.id,
                member_type="agent",
                member_id=agent.id,
                assigned_by_user_id=user_id,
                workflow_step=values.workflow_step,
                notify=values.notify_assignee,
                trigger=values.trigger,
                comment_id=assignment_comment_id,
                automation_context=automation_context,
            )
            assignee_updates = {
                "assignee_agent_id": agent.id,
                "assignee_user_id": None,
                "assignee_team_id": None,
            }
            self.record_assignment_change(
                metadata,
                user_id,
                "agent",
                agent.id,
                agent.title or agent.name,
                automation_context=automation_context,
            )
            self._start_robot_assignment(
                project=project,
                item=item,
                user_id=user_id,
                metadata=metadata,
                updates=assignee_updates,
                automation_context=automation_context,
            )
            effective_automation_context = automation_context
            if effective_automation_context is None:
                from app.schemas.issue_workflow import WorkflowExecutionConfig
                from app.services.issue_execution_configuration import (
                    execution_context,
                    project_robot_execution_config,
                )

                raw_execution_config = metadata.get("execution_config")
                execution_config = (
                    WorkflowExecutionConfig.model_validate(raw_execution_config)
                    if isinstance(raw_execution_config, dict)
                    else project_robot_execution_config(db, agent)
                )
                metadata["execution_config"] = execution_config.model_dump(mode="json")
                effective_automation_context = execution_context(
                    execution_config,
                    runtime_subject_user_id=int(agent.created_by_user_id or user_id),
                )
            if values.runner_selection is not None:
                effective_automation_context = {
                    **(effective_automation_context or {}),
                    "runner_selection": values.runner_selection.model_dump(
                        exclude_none=True
                    ),
                }
            cancelled_runs, agent_enqueued = (
                self._sync_execution_for_assignment(
                    db,
                    item=item,
                    user_id=user_id,
                    target_type="agent",
                    target_id=agent.id,
                    agent=agent,
                    team=None,
                    priority=item.priority,
                    automation_context=effective_automation_context,
                    instruction=instruction,
                    cancel_existing=False,
                )
                if assignment_created or automation_run_requested
                else ([], False)
            )
        elif values.assignee_type == "user":
            try:
                target_user_id = int(values.assignee_id)
            except ValueError as exc:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "User assignee id must be numeric",
                ) from exc
            if values.redeliver and previous_assignee_user_id != target_user_id:
                raise HTTPException(status.HTTP_409_CONFLICT, "Issue assignee changed")
            require_active_issue_user(db, target_user_id)
            from app.services.issue_assignments import issue_assignment_service

            human_assignment, assignment_created = issue_assignment_service.record(
                db,
                project_id=project.id,
                issue_id=item.id,
                member_type="human",
                member_id=str(target_user_id),
                assigned_by_user_id=user_id,
                workflow_step=values.workflow_step,
                notify=values.notify_assignee,
                trigger="redelivery" if values.redeliver else values.trigger,
                redeliver=values.redeliver,
                comment_id=assignment_comment_id,
                automation_context=automation_context,
            )
            assignee_updates = {
                "assignee_user_id": target_user_id,
                "assignee_agent_id": "",
                "assignee_team_id": None,
            }
            target = db.get(User, target_user_id)
            self.record_assignment_change(
                metadata,
                user_id,
                "user",
                str(target_user_id),
                target.user_name if target else None,
                automation_context=automation_context,
                redeliver=values.redeliver,
            )
            cancelled_runs, _ = (
                self._sync_execution_for_assignment(
                    db,
                    item=item,
                    user_id=user_id,
                    target_type="user",
                    target_id=str(target_user_id),
                    agent=None,
                    team=None,
                    priority=item.priority,
                    automation_context=automation_context,
                    instruction=instruction,
                    cancel_existing=False,
                )
                if assignment_created
                else ([], False)
            )
        elif values.assignee_type == "team":
            try:
                target_team_id = int(values.assignee_id)
            except ValueError as exc:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Team assignee id must be numeric",
                ) from exc
            team = runnable_wegent_team(
                db, user_id, target_team_id, project_id=project.id
            )
            from app.services.issue_assignments import issue_assignment_service

            _, assignment_created = issue_assignment_service.record(
                db,
                project_id=project.id,
                issue_id=item.id,
                member_type="agent",
                member_id=str(team.id),
                assigned_by_user_id=user_id,
                workflow_step=values.workflow_step,
                notify=values.notify_assignee,
                trigger=values.trigger,
                comment_id=assignment_comment_id,
                automation_context=automation_context,
            )
            assignee_updates = {
                "assignee_user_id": None,
                "assignee_agent_id": "",
                "assignee_team_id": team.id,
            }
            self.record_assignment_change(
                metadata,
                user_id,
                "team",
                str(team.id),
                team.name,
                automation_context=automation_context,
            )
            self._start_robot_assignment(
                project=project,
                item=item,
                user_id=user_id,
                metadata=metadata,
                updates=assignee_updates,
                automation_context=automation_context,
            )
            cancelled_runs, _ = (
                self._sync_execution_for_assignment(
                    db,
                    item=item,
                    user_id=user_id,
                    target_type="team",
                    target_id=str(team.id),
                    agent=None,
                    team=team,
                    priority=item.priority,
                    automation_context=automation_context,
                    instruction=instruction,
                    cancel_existing=False,
                )
                if assignment_created or automation_run_requested
                else ([], False)
            )
        elif values.assignee_type == "group":
            return self.update(
                db,
                item_id,
                user_id,
                LoopItemUpdate(
                    version=values.version,
                    assignee_group_id=values.assignee_id,
                    position=values.position,
                    runner_selection=values.runner_selection,
                    notify_assignee=values.notify_assignee,
                ),
                commit=commit,
                automation_context=automation_context,
            )
        else:  # pragma: no cover - pydantic constrains assignee_type
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown assignee type"
            )

        if (
            values.notify_assignee
            and values.assignee_type == "user"
            and (
                target_user_id != user_id
                or automation_context is not None
                or values.notify_self
                or values.redeliver
            )
            and (values.redeliver or previous_assignee_user_id != target_user_id)
        ):
            from app.services.collaboration_human_assignments import (
                notify_direct_human_assignment,
            )

            # A new root event supersedes prior root events for this recipient.
            if (
                assignment_created
                and values.workflow_step is None
                and assignment_comment_id is None
            ):
                assignment_id = human_assignment.id
            else:
                assignment = issue_assignment_service.active(
                    db,
                    issue_id=item.id,
                    member_type="human",
                    member_id=str(target_user_id),
                    workflow_step=values.workflow_step,
                )
                if assignment is None:
                    raise RuntimeError(
                        "Direct human assignment notification has no assignment"
                    )
                assignment_id = assignment.id
            human = db.get(User, target_user_id)
            if human is None:
                raise HTTPException(422, "Assignee does not exist")
            notify_direct_human_assignment(
                db,
                project=project,
                issue=item,
                human=human,
                actor_user_id=user_id,
                assignment_id=assignment_id,
            )

        metadata = advance_content_revision(metadata, actor_user_id=user_id)
        updated = self._versioned_metadata_update(
            db,
            item,
            values.version,
            metadata,
            commit=commit and position_order is None,
            automation_run_id=(automation_context or {}).get("run_id"),
            after_update=on_agent_enqueued if agent_enqueued else None,
            **assignee_updates,
        )
        if position_order is not None:
            persist_sibling_order(position_order, updated_item_id=item.id)
            if commit:
                db.commit()
            else:
                db.flush()
            db.refresh(updated)
        if cancelled_runs:
            from app.services.loop_item_executions.cancellation import (
                request_execution_cancellations,
            )

            request_execution_cancellations(cancelled_runs)
        if commit and values.assignee_type == "agent":
            agent = db.get(ProjectChatAgent, values.assignee_id)
            if agent is not None and agent.created_by_user_id:
                wake_robot_creator(
                    user_id=agent.created_by_user_id,
                    project_id=str(project_id),
                    agent_id=agent.id,
                )
        return updated

    def approve_run(
        self,
        db: Session,
        *,
        project_id: int,
        item_id: str,
        user_id: int,
        values: LoopItemApproval,
    ) -> LoopItem:
        """Approve a pending robot run. Only the robot creator can approve."""

        item, execution, agent = self._approval_scope(db, project_id, item_id, user_id)
        if item.version != values.version:
            raise HTTPException(status.HTTP_409_CONFLICT, "TODO changed")
        loop_item_execution_service.approve(
            db, execution_id=execution.id, user_id=user_id
        )
        metadata = advance_content_revision(item.metadata_json, actor_user_id=user_id)
        # The versioned update commits both the run approval and the item
        # change in one transaction; on a version race it rolls the approval
        # back instead of half-applying it.
        updated = self._versioned_metadata_update(db, item, values.version, metadata)
        if agent.created_by_user_id:
            wake_robot_creator(
                user_id=agent.created_by_user_id,
                project_id=str(project_id),
                agent_id=agent.id,
            )
        return updated

    def reject_run(
        self,
        db: Session,
        *,
        project_id: int,
        item_id: str,
        user_id: int,
        values: LoopItemApproval,
    ) -> LoopItem:
        """Reject a pending robot run. Only the robot creator can reject."""

        item, execution, agent = self._approval_scope(db, project_id, item_id, user_id)
        if item.version != values.version:
            raise HTTPException(status.HTTP_409_CONFLICT, "TODO changed")
        rejected_execution = loop_item_execution_service.reject(
            db,
            execution_id=execution.id,
            user_id=user_id,
            reason=values.reason,
        )
        metadata = advance_content_revision(item.metadata_json, actor_user_id=user_id)
        # Same transaction rule as approve_run: the versioned update owns the
        # commit so a stale-version request cannot half-apply the rejection.
        updated = self._versioned_metadata_update(db, item, values.version, metadata)
        loop_item_execution_service.push_linked_activity_after_commit(
            db, execution=rejected_execution
        )
        if agent.created_by_user_id:
            wake_robot_creator(
                user_id=agent.created_by_user_id,
                project_id=str(project_id),
                agent_id=agent.id,
            )
        return updated

    def delete(
        self, db: Session, item_id: str, user_id: int, *, version: int | None = None
    ) -> LoopItem:
        """Remove an Issue and preserve the lifecycle of its project scope."""

        item = self._get_item_row(db, item_id, for_update=True)
        if not item.cloud_project_id:
            return self._delete_unlinked_issue(db, item, user_id, version)
        self._require_item_access(db, item, user_id, action=IssueAction.EDIT_CONTENT)
        if version is not None and item.version != version:
            raise self._issue_version_conflict()
        archived_at = self._now()
        pending_parent_ids = [item.id]
        archived_items = [item]
        while pending_parent_ids:
            children = (
                db.query(LoopItem)
                .filter(
                    LoopItem.cloud_project_id == item.cloud_project_id,
                    LoopItem.parent_id.in_(pending_parent_ids),
                    loop_datetime_is_unset(LoopItem.deleted_at),
                )
                .order_by(LoopItem.id)
                .with_for_update()
                .all()
            )
            pending_parent_ids = [child.id for child in children]
            archived_items.extend(children)
        for descendant in archived_items[1:]:
            self._require_item_access(
                db, descendant, user_id, action=IssueAction.EDIT_CONTENT
            )
        item_ids = [archived_item.id for archived_item in archived_items]
        binding_targets = owned_binding_cancellation_targets(
            db,
            project_id=item.cloud_project_id,
            item_ids=item_ids,
            user_id=user_id,
        )
        active_runs = (
            db.query(LoopItemExecution)
            .filter(
                LoopItemExecution.loop_item_id.in_(item_ids),
                LoopItemExecution.status.in_(CANCELLABLE_EXECUTION_STATUSES),
            )
            .with_for_update()
            .all()
        )
        execution_item_ids = {run.loop_item_id for run in active_runs}
        for archived_item in archived_items:
            if binding_targets or archived_item.id in execution_item_ids:
                self._require_item_access(
                    db, archived_item, user_id, action=IssueAction.EXECUTE
                )
        self._tombstone_items(archived_items, archived_at)
        # Terminal cancellation reloads the Issue before projecting its activity.
        # Persist every tombstone first so that projection observes the archive
        # and preserves the Issue's business status in this same transaction.
        db.flush()
        # An archived Issue must not leave a Run owning a real process. Cancel
        # every cancellable Run of the archived subtree in the same transaction
        # so the recycle-bin rows never disagree with the execution queue.
        cancelled_runs = self._cancel_runs(
            db,
            active=active_runs,
            note="Issue was archived while the Run was active",
        )
        binding_targets = uncovered_binding_cancellation_targets(
            db, targets=binding_targets, executions=cancelled_runs
        )
        db.commit()
        db.refresh(item)
        if cancelled_runs:
            from app.services.loop_item_executions.cancellation import (
                request_execution_cancellations,
            )

            request_execution_cancellations(cancelled_runs)
        emit_runtime_cancellations(binding_targets)
        return item

    @staticmethod
    def _tombstone_items(items: list[LoopItem], deleted_at: datetime) -> None:
        for item in items:
            item.deleted_at = deleted_at
            item.version += 1

    def _delete_unlinked_issue(
        self, db: Session, item: LoopItem, user_id: int, version: int | None
    ) -> LoopItem:
        if item.created_by_user_id != user_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        if version is None:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Version is required"
            )
        if item.version != version:
            raise self._issue_version_conflict()
        deleted_at = self._now()
        self._retire_unlinked_assignment(db, item, dict(item.metadata_json or {}))
        self._tombstone_items([item], deleted_at)
        db.query(ProjectChatMessage).filter(
            ProjectChatMessage.project_id == "",
            ProjectChatMessage.task_id == item.id,
            loop_datetime_is_unset(ProjectChatMessage.deleted_at),
        ).update({"deleted_at": deleted_at})
        # The storage worker uses this tombstone and the retained attachment keys.
        db.commit()
        return item

    def _cancel_runs(self, db: Session, *, active: list, note: str) -> list:
        """Request cancellation for every cancellable Run of these TODOs."""

        cancelled_runs = []
        for execution in active:
            cancelled = loop_item_execution_service.cancel(
                db,
                execution_id=execution.id,
                note=note,
                commit=False,
            )
            if _execution_needs_runtime_cancellation(cancelled):
                cancelled_runs.append(cancelled)
        return cancelled_runs

    def restore(self, db: Session, item_id: str, user_id: int) -> list[LoopItem]:
        """Restore the TODO subtree archived in the same operation."""

        item = self._get_item_row(db, item_id, include_deleted=True)
        self._require_item_access(db, item, user_id, action=IssueAction.EDIT_CONTENT)
        if loop_datetime_value_is_unset(item.deleted_at):
            raise HTTPException(status.HTTP_409_CONFLICT, "TODO is not archived")
        archived_at = item.deleted_at
        if item.parent_id:
            parent = self._get_item_row(db, item.parent_id, include_deleted=True)
            if parent.deleted_at == archived_at:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "Restore the archived subtree from its root TODO",
                )
        restored_items = [item]
        pending_parent_ids = [item.id]
        while pending_parent_ids:
            children = (
                db.query(LoopItem)
                .filter(
                    LoopItem.cloud_project_id == item.cloud_project_id,
                    LoopItem.parent_id.in_(pending_parent_ids),
                    LoopItem.deleted_at == archived_at,
                )
                .all()
            )
            pending_parent_ids = [child.id for child in children]
            restored_items.extend(children)
        for descendant in restored_items[1:]:
            self._require_item_access(
                db, descendant, user_id, action=IssueAction.EDIT_CONTENT
            )
        for restored_item in restored_items:
            restored_item.deleted_at = None
            restored_item.version += 1
        db.flush()
        db.commit()
        for restored_item in restored_items:
            db.refresh(restored_item)
        return restored_items

    def list_deleted(
        self,
        db: Session,
        cloud_project_id: int,
        user_id: int,
        *,
        offset: int = 0,
        limit: int = 50,
    ) -> tuple[list[LoopItem], str | None]:
        """List archived subtree roots, most recently archived first."""

        access = require_cloud_project_role(
            db, cloud_project_id, user_id, BaseRole.Viewer
        )
        parent = aliased(LoopItem)
        query = (
            db.query(LoopItem)
            .outerjoin(parent, parent.id == LoopItem.parent_id)
            .filter(
                LoopItem.cloud_project_id == cloud_project_id,
                ~loop_datetime_is_unset(LoopItem.deleted_at),
                or_(
                    LoopItem.parent_id.is_(None),
                    LoopItem.parent_id == "",
                    parent.id.is_(None),
                    loop_datetime_is_unset(parent.deleted_at),
                    parent.deleted_at != LoopItem.deleted_at,
                ),
            )
        )
        if not has_permission(access.role, BaseRole.Maintainer):
            query = query.filter(visible_item_filter(user_id, access.project))
        rows = (
            query.order_by(LoopItem.deleted_at.desc(), LoopItem.id.desc())
            .offset(offset)
            .limit(limit + 1)
            .all()
        )
        has_more = len(rows) > limit
        items = rows[:limit]
        next_cursor = str(offset + limit) if has_more else None
        return items, next_cursor

    def _require_parent(
        self, db: Session, parent_id: str, cloud_project_id: int
    ) -> LoopItem:
        parent = db.get(LoopItem, parent_id)
        if parent is None or not loop_datetime_value_is_unset(parent.deleted_at):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Parent TODO not found"
            )
        if str(parent.cloud_project_id) != str(cloud_project_id):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Parent TODO must belong to the same project",
            )
        return parent

    def _validate_parent_change(
        self, db: Session, item: LoopItem, parent_id: str | None
    ) -> None:
        if parent_id is None:
            return
        if parent_id == item.id:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "TODO cannot be its own parent"
            )
        parent = self._require_parent(db, parent_id, item.cloud_project_id)
        visited = {item.id}
        while parent is not None:
            if parent.id in visited:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "TODO hierarchy cannot contain a cycle",
                )
            visited.add(parent.id)
            parent = db.get(LoopItem, parent.parent_id) if parent.parent_id else None

    def bind_task(
        self,
        db: Session,
        item_id: str,
        values: LoopItemTaskBind,
        user_id: int,
    ) -> LoopItemTaskBinding:
        return self._bind_task(
            db,
            item_id=item_id,
            values=values,
            user_id=user_id,
            allow_automated_stage=False,
        )

    def bind_execution_task(
        self,
        db: Session,
        *,
        item_id: str,
        values: LoopItemTaskBind,
        user_id: int,
        stage_snapshot: dict[str, Any] | None = None,
        commit: bool = True,
    ) -> LoopItemTaskBinding:
        """Bind a trusted Issue execution, optionally to its workflow stage."""

        return self._bind_task(
            db,
            item_id=item_id,
            values=values,
            user_id=user_id,
            allow_automated_stage=True,
            stage_snapshot=stage_snapshot,
            commit=commit,
        )

    def _task_binding_issue(
        self, db: Session, item_id: str, user_id: int, *, for_update: bool = False
    ) -> LoopItem:
        item = self._get_item_row(db, item_id, for_update=for_update)
        self._require_issue_access(db, item, user_id, allow_no_project=True)
        return item

    def _require_issue_access(
        self,
        db: Session,
        item: LoopItem,
        user_id: int,
        *,
        allow_no_project: bool,
        action: IssueAction | None = None,
    ) -> None:
        if item.cloud_project_id:
            self._require_item_access(db, item, user_id, action=action)
            return
        if allow_no_project:
            if item.created_by_user_id == user_id:
                return
            participation = (
                db.query(LoopItem.id)
                .filter(LoopItem.id == item.id, issue_participation_filter(user_id))
                .first()
            )
            if participation is not None:
                return
        raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")

    def _bind_task(
        self,
        db: Session,
        *,
        item_id: str,
        values: LoopItemTaskBind,
        user_id: int,
        allow_automated_stage: bool,
        stage_snapshot: dict[str, Any] | None = None,
        commit: bool = True,
    ) -> LoopItemTaskBinding:
        item = self._task_binding_issue(db, item_id, user_id, for_update=True)
        if values.stand_in_conversation_id:
            if not item.cloud_project_id:
                raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
            from app.services.loop_items.stand_in_conversations import (
                require_conversation_reservation,
            )

            require_conversation_reservation(
                db, item=item, values=values, user_id=user_id
            )
        if item.cloud_project_id:
            self._require_item_access(db, item, user_id, action=IssueAction.EXECUTE)
        self._validate_backend_task(db, values.backend_task_id, user_id)
        logger.info(
            "[LoopItem] Bind runtime session: item=%s runtime_task=%s team=%s model_selected=%s",
            item_id,
            values.task_id,
            values.wegent_team_id,
            values.model_selection is not None,
        )
        bindings = active_task_binding_query(
            db,
            user_id=user_id,
            device_id=values.device_id,
            task_id=values.task_id,
            lock=True,
        ).all()
        active = bindings[0] if bindings else None
        for duplicate in bindings[1:]:
            duplicate.unlinked_at = self._now()
        if active is not None:
            if active.loop_item_id == item_id:
                if values.task_title and active.task_title != values.task_title:
                    active.task_title = values.task_title
                metadata_updates = _task_binding_metadata(values)
                if metadata_updates:
                    active.metadata_json = {
                        **(
                            active.metadata_json
                            if isinstance(active.metadata_json, dict)
                            else {}
                        ),
                        **metadata_updates,
                    }
                if item.cloud_project_id:
                    self.ensure_collaborator(
                        db, item, user_id, user_id, "task", commit=False
                    )
                if commit:
                    db.commit()
                    db.refresh(active)
                else:
                    db.flush()
                return active
            active.unlinked_at = self._now()
        binding = LoopItemTaskBinding(
            cloud_project_id=item.cloud_project_id or None,
            loop_item_id=item_id,
            task_user_id=user_id,
            device_id=values.device_id,
            task_id=values.task_id,
            task_title=values.task_title,
            backend_task_id=values.backend_task_id,
            linked_by_user_id=user_id,
            linked_at=self._now(),
            metadata_json=_task_binding_metadata(values) or None,
        )
        db.add(binding)
        if item.cloud_project_id:
            self.ensure_collaborator(db, item, user_id, user_id, "task", commit=False)
        if commit:
            db.commit()
            db.refresh(binding)
        else:
            db.flush()
        return binding

    def bind_project_task(
        self,
        db: Session,
        cloud_project_id: int,
        values: LoopItemTaskBind,
        user_id: int,
        *,
        commit: bool = True,
    ) -> LoopItemTaskBinding:
        """Associate a runtime Task with a cloud project without choosing a TODO."""

        require_cloud_project_role(db, cloud_project_id, user_id, BaseRole.Viewer)
        self._validate_backend_task(db, values.backend_task_id, user_id)
        bindings = active_task_binding_query(
            db,
            user_id=user_id,
            device_id=values.device_id,
            task_id=values.task_id,
            lock=True,
        ).all()
        active = bindings[0] if bindings else None
        for duplicate in bindings[1:]:
            duplicate.unlinked_at = self._now()
        if active is not None:
            if (
                str(active.cloud_project_id) == str(cloud_project_id)
                and not active.loop_item_id
            ):
                if values.task_title and active.task_title != values.task_title:
                    active.task_title = values.task_title
                metadata_updates = _task_binding_metadata(
                    values, include_workflow_node=False
                )
                if metadata_updates:
                    active.metadata_json = {
                        **(
                            active.metadata_json
                            if isinstance(active.metadata_json, dict)
                            else {}
                        ),
                        **metadata_updates,
                    }
                if commit:
                    db.commit()
                    db.refresh(active)
                else:
                    db.flush()
                return active
            active.unlinked_at = self._now()
        binding = LoopItemTaskBinding(
            cloud_project_id=cloud_project_id,
            loop_item_id=None,
            task_user_id=user_id,
            device_id=values.device_id,
            task_id=values.task_id,
            task_title=values.task_title,
            backend_task_id=values.backend_task_id,
            linked_by_user_id=user_id,
            linked_at=self._now(),
            metadata_json=_task_binding_metadata(values, include_workflow_node=False)
            or None,
        )
        db.add(binding)
        if commit:
            db.commit()
            db.refresh(binding)
        else:
            db.flush()
        return binding

    def unbind_runtime_task(
        self,
        db: Session,
        *,
        item_id: str | None,
        values: LoopItemTaskBind,
        user_id: int,
    ) -> None:
        """Remove a runtime task binding after a failed Backend dispatch."""

        self._unbind_task_bindings(db, values, user_id, item_id=item_id)

    def find_cloud_context(
        self,
        db: Session,
        user_id: int,
        device_id: str,
        task_id: str,
    ) -> tuple[LoopItemTaskBinding, CloudProject, LoopItem | None]:
        binding = (
            db.query(LoopItemTaskBinding)
            .filter(
                LoopItemTaskBinding.task_user_id == user_id,
                LoopItemTaskBinding.device_id == device_id,
                LoopItemTaskBinding.task_id == task_id,
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
            )
            .first()
        )
        if binding is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Cloud context not found")
        project = db.get(CloudProject, binding.cloud_project_id)
        if project is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Cloud project not found")
        require_cloud_project_role(db, project.id, user_id, BaseRole.Viewer)
        item = db.get(LoopItem, binding.loop_item_id) if binding.loop_item_id else None
        return binding, project, item

    def unbind_cloud_context(
        self, db: Session, values: LoopItemTaskBind, user_id: int
    ) -> None:
        self._unbind_task_bindings(db, values, user_id)

    @staticmethod
    def _validate_backend_task(
        db: Session, backend_task_id: int | None, user_id: int
    ) -> None:
        if backend_task_id is None:
            return
        backend_task = task_store.get_task_by_states(
            db,
            task_id=backend_task_id,
            states=TaskResource.is_active_query(),
            user_id=user_id,
        )
        if backend_task is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Task not found")

    def _unbind_task_bindings(
        self,
        db: Session,
        values: LoopItemTaskBind,
        user_id: int,
        *,
        item_id: str | None = None,
    ) -> None:
        query = active_task_binding_query(
            db,
            user_id=user_id,
            device_id=values.device_id,
            task_id=values.task_id,
            lock=True,
        )
        if item_id is not None:
            query = query.filter(LoopItemTaskBinding.loop_item_id == item_id)
        bindings = query.all()
        if not bindings:
            return
        now = self._now()
        for binding in bindings:
            binding.unlinked_at = now
        db.commit()

    def list_task_bindings(
        self, db: Session, item_id: str, user_id: int
    ) -> list[LoopItemTaskBinding]:
        self._task_binding_issue(db, item_id, user_id)
        return (
            db.query(LoopItemTaskBinding)
            .filter(
                LoopItemTaskBinding.loop_item_id == item_id,
                LoopItemTaskBinding.task_user_id == user_id,
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
                loop_datetime_is_unset(LoopItemTaskBinding.deleted_at),
            )
            .order_by(
                LoopItemTaskBinding.linked_at.desc(),
                LoopItemTaskBinding.id.desc(),
            )
            .all()
        )

    def list_project_task_bindings(
        self,
        db: Session,
        project_id: int,
        user_id: int,
        *,
        item_ids: list[str],
    ) -> list[LoopItemTaskBinding]:
        access = require_cloud_project_role(db, project_id, user_id)
        return self.list_project_task_bindings_for_access(
            db, access, user_id=user_id, item_ids=item_ids
        )

    def list_project_task_bindings_for_access(
        self,
        db: Session,
        access: CloudProjectAccess,
        *,
        user_id: int,
        item_ids: list[str],
    ) -> list[LoopItemTaskBinding]:
        if not item_ids:
            return []
        return (
            db.query(LoopItemTaskBinding)
            .filter(
                LoopItemTaskBinding.cloud_project_id == access.project.id,
                LoopItemTaskBinding.task_user_id == user_id,
                LoopItemTaskBinding.loop_item_id.in_(item_ids),
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
                loop_datetime_is_unset(LoopItemTaskBinding.deleted_at),
            )
            .order_by(
                LoopItemTaskBinding.loop_item_id.asc(),
                LoopItemTaskBinding.linked_at.desc(),
                LoopItemTaskBinding.id.desc(),
            )
            .all()
        )

    def unbind_task(
        self,
        db: Session,
        item_id: str,
        values: LoopItemTaskBind,
        user_id: int,
    ) -> None:
        self._task_binding_issue(db, item_id, user_id, for_update=True)
        self._unbind_task_bindings(db, values, user_id, item_id=item_id)

    def find_for_runtime_task(
        self,
        db: Session,
        user_id: int,
        device_id: str,
        task_id: str,
    ) -> LoopItem:
        binding = active_task_binding_query(
            db, user_id=user_id, device_id=device_id, task_id=task_id
        ).first()
        if binding is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Linked TODO not found")
        return self.get(db, binding.loop_item_id, user_id)

    def list_my_work(
        self,
        db: Session,
        user_id: int,
        *,
        limit: int = MY_WORK_ITEM_LIMIT,
    ) -> list[dict[str, object]]:
        items, _ = self.list_my_work_page(db, user_id, limit=limit)
        return items

    @trace_sync("loop_items.my_work.page", tracer_name="backend")
    def list_my_work_page(
        self,
        db: Session,
        user_id: int,
        *,
        limit: int = MY_WORK_ITEM_LIMIT,
        cursor: str | None = None,
        assigned_only: bool = False,
        created_only: bool = False,
        include_completed: bool = True,
        attention: bool = False,
        order: str | None = None,
        unlinked: bool = False,
        archived: bool = False,
    ) -> tuple[list[dict[str, object]], str | None]:
        if limit < 1 or limit > MY_WORK_ITEM_LIMIT:
            raise ValueError(f"limit must be between 1 and {MY_WORK_ITEM_LIMIT}")
        from app.services.cloud_project_visibility import ROLES_BY_PRIORITY
        from app.services.collaboration_permissions import (
            collaboration_permission_service,
        )
        from app.services.loop_items.my_work_cursor import (
            decode_my_work_cursor,
            encode_my_work_cursor,
        )
        from app.services.loop_items.my_work_ordering import attention_order

        order = order or ("attention" if attention else "recent")
        attention = order != "recent"
        before = decode_my_work_cursor(cursor, user_id, attention, order)
        rank, priority, activity = (
            attention_order(user_id, assigned_only, order)
            if attention
            else (
                cast(literal(0), Integer),
                cast(literal(0), Integer),
                cast(LoopItem.updated_at, String),
            )
        )
        project_roles = (
            []
            if unlinked
            else collaboration_permission_service.filter(db, user_id).all()
        )
        participating = not (assigned_only or created_only or unlinked)
        if not project_roles and not unlinked and not participating:
            return [], None
        access_by_project = {
            project.id: CloudProjectAccess(project, ROLES_BY_PRIORITY[priority])
            for project, priority in project_roles
        }
        project_by_id = {
            project_id: access.project
            for project_id, access in access_by_project.items()
        }
        invitation = (
            invited_project_issue_filter(user_id) if participating else literal(False)
        )
        my_work_filters = [loop_datetime_is_unset(LoopItem.deleted_at)]
        if unlinked:
            my_work_filters.extend(
                [
                    or_(
                        LoopItem.cloud_project_id.is_(None),
                        LoopItem.cloud_project_id == "",
                    ),
                    issue_participation_filter(user_id),
                    func.coalesce(
                        LoopItem.metadata_json["archived"].as_boolean(), False
                    )
                    == archived,
                ]
            )
        else:
            visible = LoopItem.cloud_project_id.in_(
                project_by_id
            ) & related_item_filter(user_id)
            if participating:
                visible = or_(visible, invitation)
            my_work_filters.append(visible)
        if created_only:
            my_work_filters.append(LoopItem.created_by_user_id == user_id)
        if assigned_only:
            my_work_filters.append(LoopItem.assignee_user_id == user_id)
        if not include_completed:
            my_work_filters.append(LoopItem.status.notin_(["completed", "cancelled"]))
        if before is not None:
            updated_at, item_id, before_rank, before_priority = before
            before_time = bindparam(
                "my_work_before_updated_at", updated_at, type_=String()
            )
            my_work_filters.append(
                or_(
                    rank > before_rank,
                    and_(rank == before_rank, priority > before_priority),
                    and_(
                        rank == before_rank,
                        priority == before_priority,
                        or_(
                            (
                                activity > before_time
                                if order == "assignment"
                                else activity < before_time
                            ),
                            (activity == before_time) & (LoopItem.id < item_id),
                        ),
                    ),
                )
            )
        rows = (
            db.query(
                LoopItem,
                activity.label("cursor_updated_at"),
                rank.label("attention_rank"),
                priority.label("attention_priority"),
                invitation.label("explicit_invitation"),
            )
            .filter(*my_work_filters)
            .order_by(
                rank,
                priority,
                activity.asc() if order == "assignment" else activity.desc(),
                LoopItem.id.desc(),
            )
            .limit(limit + 1)
            .all()
        )
        has_more = len(rows) > limit
        rows = rows[:limit]
        items = [row[0] for row in rows]
        # Advance by database rows even if a provider cannot project this page.
        # Preserve database precision; SQLite CURRENT_TIMESTAMP omits fractions.
        next_cursor = (
            encode_my_work_cursor(
                rows[-1][1],
                items[-1].id,
                user_id,
                (rows[-1][2], rows[-1][3]) if attention else None,
                order,
            )
            if has_more
            else None
        )
        # Keep guest summaries out of project-level projections and provider fan-out.
        page_items = items
        summary_ids = set()
        for row in rows:
            item = row[0]
            if not item.cloud_project_id:
                continue
            access = access_by_project.get(item.cloud_project_id)
            if access is None or (
                row.explicit_invitation
                and access.is_viewer
                and access.project.task_provider in {"gitlab", "github"}
            ):
                summary_ids.add(item.id)
        items = [item for item in page_items if item.id not in summary_ids]
        result: list[dict[str, object]] = []
        item_ids = [item.id for item in items]
        binding_rows = (
            db.query(LoopItemTaskBinding)
            .filter(
                LoopItemTaskBinding.loop_item_id.in_(item_ids),
                LoopItemTaskBinding.task_user_id == user_id,
                loop_datetime_is_unset(LoopItemTaskBinding.deleted_at),
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
            )
            .all()
            if item_ids
            else []
        )
        bindings_by_item: dict[str, list[LoopItemTaskBinding]] = {}
        for binding in binding_rows:
            if binding.loop_item_id:
                bindings_by_item.setdefault(binding.loop_item_id, []).append(binding)
        active_task_items = set(bindings_by_item)
        from app.services.issue_assignments import issue_assignment_service

        assignments = issue_assignment_service.active_for_issues(db, item_ids)
        personal_assignments = {
            issue_id: max(personal, key=lambda assignment: assignment.created_at)
            for issue_id, rows in assignments.items()
            if (
                personal := [
                    row
                    for row in rows
                    if row.member_type == "human" and row.member_id == str(user_id)
                ]
            )
        }
        author_ids = {row.assigned_by_user_id for row in personal_assignments.values()}
        authors = (
            {
                row.id: row.user_name
                for row in db.query(User).filter(User.id.in_(author_ids)).all()
            }
            if author_ids
            else {}
        )
        contexts = {
            issue_id: {
                "body": assignment.comment.description or "",
                "created_by_user_name": authors.get(assignment.assigned_by_user_id),
                "created_at": database_datetime_as_utc(db, assignment.created_at),
            }
            for issue_id, assignment in personal_assignments.items()
        }
        external_index_rows = [
            item
            for item in items
            if not unlinked
            and isinstance(item.metadata_json, dict)
            and (
                item.metadata_json.get("external_index") is True
                or item.metadata_json.get("external_shadow") is True
            )
        ]
        external_item_ids = {item.id for item in external_index_rows}
        ordinary_items = [item for item in items if item.id not in external_item_ids]
        ordinary_by_project: dict[str, list[LoopItem]] = {}
        for item in ordinary_items:
            ordinary_by_project.setdefault(item.cloud_project_id, []).append(item)
        ordinary_views: dict[str, dict[str, object]] = {}
        if ordinary_items:
            read_context = LoopItemReadContext.load_for_projects(
                db,
                ordinary_items,
                user_id,
                [
                    access_by_project[project_id]
                    for project_id in ordinary_by_project
                    if project_id
                ],
                active_assignments=assignments,
            )
            for project_id, project_items in ordinary_by_project.items():
                for view in self.response_values_many(
                    db,
                    project_items,
                    user_id,
                    access=access_by_project.get(project_id),
                    read_context=read_context,
                ):
                    ordinary_views[str(view["id"])] = view
        executions_by_item: dict[str, object] = {}
        if external_item_ids:
            from app.models.loop_item_execution import LoopItemExecution

            execution_rows = (
                db.query(LoopItemExecution)
                .filter(
                    LoopItemExecution.loop_item_id.in_(external_item_ids),
                )
                .order_by(LoopItemExecution.id.desc())
                .all()
            )
            for execution in execution_rows:
                executions_by_item.setdefault(execution.loop_item_id, execution)
        agent_ids = {
            row.agent_id for row in executions_by_item.values() if row.agent_id
        }
        team_ids = {row.team_id for row in executions_by_item.values() if row.team_id}
        agents = (
            {
                row.id: row
                for row in db.query(ProjectChatAgent).filter(
                    ProjectChatAgent.id.in_(agent_ids)
                )
            }
            if agent_ids
            else {}
        )
        teams = (
            {row.id: row for row in db.query(Kind).filter(Kind.id.in_(team_ids))}
            if team_ids
            else {}
        )
        external_views: dict[str, dict[str, object]] = {}
        # External provider index rows are local pointers only; batch their live
        # provider reads per project so My Work does not serialize remote calls.
        if external_index_rows:
            from app.services.loop_items.external_provider import (
                external_loop_item_provider,
            )

            rows_by_project: dict[str, list[LoopItem]] = {}
            for item in external_index_rows:
                rows_by_project.setdefault(str(item.cloud_project_id), []).append(item)
            for project_id, project_rows in rows_by_project.items():
                try:
                    views = external_loop_item_provider.get_many(
                        db,
                        project_id,
                        user_id,
                        [item.id for item in project_rows],
                    )
                except Exception:
                    logger.warning(
                        "[MyWork] Skip external project id=%s",
                        project_id,
                        exc_info=True,
                    )
                    continue
                external_views.update(
                    {
                        str(view["id"]): view
                        for view in views
                        if isinstance(view.get("id"), str)
                    }
                )

        for item in page_items:
            if item.id in summary_ids:
                result.append(invited_issue_summary(item))
                continue
            execution = executions_by_item.get(item.id)
            metadata = (
                item.metadata_json if isinstance(item.metadata_json, dict) else {}
            )
            if (
                metadata.get("external_index") is True
                or metadata.get("external_shadow") is True
            ):
                view = external_views.get(item.id)
                if view is None:
                    continue
                project = project_by_id.get(str(item.cloud_project_id))
                if project is None:
                    continue
                metadata = (
                    item.metadata_json if isinstance(item.metadata_json, dict) else {}
                )
                assignment_history = metadata.get(ASSIGNMENT_HISTORY_KEY)
                projected_ai_state = (
                    execution_ai_state_from_resources(
                        execution,
                        existing=view.get("ai_state"),
                        agent=agents.get(execution.agent_id),
                        team=teams.get(execution.team_id),
                    )
                    if execution is not None
                    else view.get("ai_state")
                )
                result.append(
                    {
                        **view,
                        "processing_actor": execution_processing_actor(
                            execution, projected_ai_state
                        ),
                        "human_waiting_since": execution_human_waiting_since(execution),
                        "project_key": project.project_key,
                        "project_name": project.name,
                        "has_active_task": item.id in active_task_items,
                        "task_bindings": bindings_by_item.get(item.id, []),
                        "assignment_context": contexts.get(item.id),
                        "assignment_history": (
                            assignment_history
                            if isinstance(assignment_history, list)
                            else []
                        ),
                        # External provider tasks never carry status history.
                        "status_history": [],
                    }
                )
                continue
            project = project_by_id.get(item.cloud_project_id)
            result.append(
                {
                    **ordinary_views[item.id],
                    "project_key": project.project_key if project else "",
                    "project_name": project.name if project else "",
                    "has_active_task": item.id in active_task_items,
                    "task_bindings": bindings_by_item.get(item.id, []),
                    "assignment_context": contexts.get(item.id),
                }
            )
        if attention:
            keys = {
                row[0].id: (
                    row[2],
                    row[3],
                    database_datetime_as_utc(
                        db, datetime.fromisoformat(row[1])
                    ).isoformat(),
                )
                for row in rows
            }
            for view in result:
                view["attention_order"] = keys[view["id"]]
                view["human_requests"] = (view.get("metadata_json") or {}).get(
                    "human_requests", []
                )
        return result, next_cursor

    @classmethod
    def _can_approve_run(
        cls,
        db: Session,
        *,
        item: LoopItem,
        execution: LoopItemExecution | None,
        user_id: int,
        agents: dict[str, ProjectChatAgent] | None = None,
        check_live_group: bool = False,
    ) -> bool:
        """Whether the current user is the assigned robot's creator and this
        run is waiting for their manual approval."""

        if execution is None or execution.status != "pending_approval":
            return False
        try:
            agent = cls._approval_agent(db, item, execution, agents)
            if agent is None or agent.created_by_user_id != user_id:
                return False
            if check_live_group and not item.assignee_agent_id:
                cls._require_live_group_leader(db, item, execution, agent)
        except HTTPException:
            return False
        return True

    @staticmethod
    def _approval_agent(
        db: Session,
        item: LoopItem,
        execution: LoopItemExecution | None,
        agents: dict[str, ProjectChatAgent] | None = None,
    ) -> ProjectChatAgent | None:
        if (
            execution is not None
            and item.assignee_agent_id
            and execution.runtime_origin_context.get("dispatch_kind")
            == "collaboration_group"
        ):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Issue assignment has changed"
            )
        agent_id = item.assignee_agent_id or (execution.agent_id if execution else None)
        if not agent_id:
            return None
        agent = (
            agents.get(agent_id)
            if agents is not None
            else db.get(ProjectChatAgent, agent_id)
        )
        if agent is None or execution is None or item.assignee_agent_id:
            return agent

        from app.services.collaboration_group_execution import (
            collaboration_group_agent_matches,
            collaboration_group_snapshot_for_dispatch,
        )
        from app.services.issue_coordination import current_dispatch_id

        snapshot = collaboration_group_snapshot_for_dispatch(
            item=item, execution=execution
        )
        context = execution.runtime_origin_context
        if (
            context.get("dispatch_protocol_version") != 2
            or context.get("dispatch_id") != current_dispatch_id(item)
            or context.get("dispatch_task_id") != item.id
            or context.get("dispatch_role") != "manager"
            or context.get("manager_agent_id") != agent.id
            or execution.loop_item_id != item.id
            or execution.cloud_project_id != item.cloud_project_id
            or agent.cloud_project_id != item.cloud_project_id
            or agent.status != "active"
            or not loop_datetime_value_is_unset(agent.deleted_at)
            or not collaboration_group_agent_matches(snapshot.get("leader"), agent)
        ):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Issue assignment has changed"
            )
        return agent

    @staticmethod
    def _require_live_group_leader(
        db: Session,
        item: LoopItem,
        execution: LoopItemExecution,
        agent: ProjectChatAgent,
    ) -> None:
        from app.services.collaboration_group_execution import (
            collaboration_group_agent_matches,
        )
        from app.services.collaboration_permissions import (
            collaboration_permission_service,
        )

        group_id = str(execution.runtime_origin_context["collaboration_group_id"])
        group = collaboration_permission_service.require_project_group(
            db, item.cloud_project_id, group_id
        )
        leader = ((group.json or {}).get("spec") or {}).get("leader")
        if not collaboration_group_agent_matches(leader, agent):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Collaboration group leader has changed"
            )

    def _approval_scope(
        self, db: Session, project_id: int, item_id: str, user_id: int
    ) -> tuple[LoopItem, LoopItemExecution, ProjectChatAgent]:
        item = self._get_item_row(db, item_id, for_update=True)
        if item.cloud_project_id != str(project_id):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "TODO not found")
        self._require_issue_access(db, item, user_id, allow_no_project=False)
        execution = loop_item_execution_service.active_for_item(db, item_id=item.id)
        if execution is None and not item.assignee_agent_id:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Task is not assigned to a robot"
            )
        agent = self._approval_agent(db, item, execution)
        if agent is None or agent.created_by_user_id != user_id:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "Only the robot creator can approve or reject this run",
            )
        require_cloud_project_role(db, project_id, user_id, BaseRole.Viewer)
        if execution is None:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Task is not assigned to a robot"
            )
        if not item.assignee_agent_id:
            self._require_live_group_leader(db, item, execution, agent)
        return item, execution, agent

    @staticmethod
    def record_assignment_change(
        metadata: dict,
        user_id: int,
        to_type: str | None,
        to_id: str | None,
        to_name: str | None,
        *,
        automation_context: dict[str, Any] | None = None,
        actor_agent: ProjectChatAgent | None = None,
        redeliver: bool = False,
    ) -> None:
        """Record who assigned to whom. Run state lives in the execution table."""

        history = metadata.get(ASSIGNMENT_HISTORY_KEY)
        history = list(history) if isinstance(history, list) else []
        action = "reassign" if history or redeliver else "assign"
        if to_id is None:
            action = "unassign"
        now = LoopItemService._now()
        history.append(
            {
                "by_user_id": user_id,
                **automation_history_actor(automation_context),
                **(
                    {
                        "by_agent_id": str(actor_agent.id),
                        "by_agent_name": actor_agent.title or actor_agent.name,
                    }
                    if actor_agent is not None
                    else {}
                ),
                "to_type": to_type,
                "to_id": to_id,
                "to_name": to_name,
                "action": action,
                **({"redeliver": True} if redeliver else {}),
                "at": now.isoformat(),
            }
        )
        metadata[ASSIGNMENT_HISTORY_KEY] = history

    def _start_robot_assignment(
        self,
        *,
        project: CloudProject,
        item: LoopItem,
        user_id: int,
        metadata: dict[str, Any],
        updates: dict[str, Any],
        trigger: str = "robot_assignment",
        automation_context: dict[str, Any] | None = None,
    ) -> None:
        """Advance a robot-owned Issue into the in-progress column.

        When the board has the standard column and the Issue is not completed,
        record the actual transition in ``metadata`` and ``updates``.
        """
        started = automatic_project_status(
            project, current_status=item.status, candidate_status="in_progress"
        )
        if started == item.status:
            return
        write_status_change(
            metadata,
            project=project,
            from_status=item.status,
            to_status=started,
            trigger=trigger,
            by_user_id=user_id,
            automation_context=automation_context,
        )
        updates.update(status=started, completed_at=None, sort_order=0)

    def _sync_execution_for_assignment(
        self,
        db: Session,
        *,
        item: LoopItem,
        user_id: int,
        target_type: str,
        target_id: str | None,
        agent: ProjectChatAgent | None,
        team: Kind | None,
        priority: str | None,
        automation_context: dict[str, Any] | None = None,
        instruction: str | None = None,
        cancel_existing: bool = True,
    ) -> tuple[list, bool]:
        """Return cancelled runs and whether a project agent was enqueued.

        Assignment creation passes ``cancel_existing=False`` because active
        assignments and their Runs are non-exclusive. Configuration refreshes
        may explicitly replace an existing Run.
        """

        from app.models.loop_item_execution import LoopItemExecution

        cancelled_runs = []
        if cancel_existing:
            active = (
                db.query(LoopItemExecution)
                .filter(
                    LoopItemExecution.loop_item_id == item.id,
                    LoopItemExecution.status.in_(CANCELLABLE_EXECUTION_STATUSES),
                )
                .all()
            )
            for execution in active:
                cancelled = loop_item_execution_service.cancel(
                    db,
                    execution_id=execution.id,
                    note="Execution configuration changed before the Run finished",
                    commit=False,
                )
                if _execution_needs_runtime_cancellation(cancelled):
                    cancelled_runs.append(cancelled)
        if (
            item.status == "completed"
            and status_automation_target(automation_context) != "completed"
        ):
            return cancelled_runs, False
        if target_type == "agent" and agent is not None:
            config = bot_config(agent)
            loop_item_execution_service.create_for_assignment(
                db,
                loop_item_id=item.id,
                cloud_project_id=item.cloud_project_id,
                agent=agent,
                assigner_user_id=user_id,
                environment=str(config.get("execution_environment") or "local"),
                execution_device_id=(
                    config.get("execution_device_id")
                    if isinstance(config.get("execution_device_id"), str)
                    else None
                ),
                priority=priority,
                automation_context=automation_context,
                instruction=instruction,
            )
            return cancelled_runs, True
        if target_type == "team" and team is not None:
            loop_item_execution_service.create_for_team_assignment(
                db,
                loop_item_id=item.id,
                cloud_project_id=item.cloud_project_id,
                team=team,
                assigner_user_id=user_id,
                priority=priority,
                automation_context=automation_context,
            )
        return cancelled_runs, False

    def refresh_agent_execution_configuration(
        self,
        db: Session,
        *,
        item: LoopItem,
        user_id: int,
        commit: bool = True,
    ) -> LoopItem:
        if not item.assignee_agent_id:
            return item
        agent = db.get(ProjectChatAgent, item.assignee_agent_id)
        if agent is None or agent.status != "active":
            return item
        from app.schemas.issue_workflow import WorkflowExecutionConfig
        from app.services.issue_execution_configuration import (
            execution_context,
            project_robot_execution_config,
        )

        metadata = item.metadata_json if isinstance(item.metadata_json, dict) else {}
        raw_config = metadata.get("execution_config")
        config = (
            WorkflowExecutionConfig.model_validate(raw_config)
            if isinstance(raw_config, dict)
            else project_robot_execution_config(db, agent)
        )
        self._sync_execution_for_assignment(
            db,
            item=item,
            user_id=user_id,
            target_type="agent",
            target_id=agent.id,
            agent=agent,
            team=None,
            priority=item.priority,
            automation_context=execution_context(
                config,
                runtime_subject_user_id=int(agent.created_by_user_id or user_id),
            ),
        )
        if commit:
            db.commit()
        else:
            db.flush()
        db.refresh(item)
        return item

    @staticmethod
    def _approval_view(execution: object) -> dict | None:
        """Project the execution approval fields into the task response shape."""

        status = getattr(execution, "approval_status", None)
        if not status:
            return None
        view: dict[str, object] = {"status": status}
        if status == "pending":
            view["requested_at"] = (
                getattr(execution, "queued_at", None).isoformat()
                if getattr(execution, "queued_at", None)
                else None
            )
        if status == "approved":
            view["approved_by_user_id"] = getattr(
                execution, "approved_by_user_id", None
            )
            view["approved_at"] = (
                getattr(execution, "approved_at", None).isoformat()
                if getattr(execution, "approved_at", None)
                else None
            )
        if status == "rejected":
            view["rejected_reason"] = getattr(execution, "rejected_reason", None)
        return view

    @staticmethod
    def _versioned_metadata_update(
        db: Session,
        item: LoopItem,
        version: int,
        metadata: dict,
        *,
        commit: bool = True,
        automation_run_id: str | None = None,
        after_update: Callable[[Session], None] | None = None,
        **updates: object,
    ) -> LoopItem:
        previous_status = item.status
        updates = {**updates, "metadata_json": metadata}
        connection = db.connection()
        updates = adapt_loop_node_values_for_dialect(
            updates,
            connection.dialect.name,
            loop_node_non_nullable_attributes(connection),
        )
        updated = (
            db.query(LoopItem)
            .filter(LoopItem.id == item.id, LoopItem.version == version)
            .update({**updates, "version": LoopItem.version + 1})
        )
        if updated != 1:
            db.rollback()
            raise HTTPException(status.HTTP_409_CONFLICT, "TODO changed")
        if updates.get("status") is not None and updates["status"] != previous_status:
            from app.services.project_internal_events import queue_issue_status_changed

            db.refresh(item)
            queue_issue_status_changed(
                db,
                item=item,
                previous_status=previous_status,
                automation_run_id=automation_run_id,
            )
        # Terminal projection reloads the Issue, so persist assignment metadata first.
        if after_update:
            after_update(db)
        db.flush()
        if commit:
            db.commit()
        db.refresh(item)
        return item

    @staticmethod
    def _now() -> datetime:
        return datetime.now(timezone.utc).replace(tzinfo=None)


loop_item_service = LoopItemService()
