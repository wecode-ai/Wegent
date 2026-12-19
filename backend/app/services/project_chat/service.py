# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Persistence and authorization for shared project chat messages."""

import hashlib
import logging
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.timezone import database_datetime_as_utc
from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemTaskBinding,
    ProjectChatAgent,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
    loop_unset_datetime_for_connection,
)
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.schemas.base_role import BaseRole, has_permission
from app.schemas.issue_activity_comment import (
    AssistantPublicationSource,
    AutomationPublicationSource,
)
from app.schemas.kind import Bot, Shell, Team
from app.schemas.project_chat import (
    ProjectChatAgentCreate,
    ProjectChatAgentFailure,
    ProjectChatAgentStart,
    ProjectChatAgentUpdate,
    ProjectChatAgentView,
    ProjectChatMention,
    ProjectChatMessageView,
    ProjectChatSend,
    ProjectChatSubscribe,
    ProjectChatWorkspaceBinding,
    ProjectChatWorkspaceBindingView,
)
from app.services.cloud_projects.access import (
    CloudProjectAccess,
    require_cloud_project_role,
)
from app.services.collaboration_permissions import (
    ACTION_ROLES,
    project_agent_visible,
    require_project_agent_visibility,
)
from app.services.device.identity import (
    device_identity_ids,
    record_id_from_route,
    resolve_owned_device_alias,
)
from app.services.device.runtime_route import runtime_device_route_id
from app.services.execution_permission_scope import execution_resource_scope
from app.services.ghost_capabilities import (
    load_ghost_chain,
    merge_ghost_capabilities,
)
from app.services.loop_item_events import publish_loop_item_changed
from app.services.loop_item_status_history import (
    automatic_project_status,
    write_status_change,
)
from app.services.loop_item_unread import advance_content_revision
from app.services.loop_items.access import can_view_item, item_access_from_project
from app.services.loop_items.change_requests import update_change_request_source
from app.services.notification_copy import comment_preview
from app.services.project_chat.agent_permissions import (
    can_edit_project_definition,
    preserve_redacted_mcp_servers,
)
from app.services.project_chat.mention_notification import (
    notify_project_chat_mentions,
)
from app.services.project_chat.workspace_binding import (
    WORKSPACE_BINDING_METADATA_KEY,
    adapt_legacy_workspace_binding,
    normalize_workspace_binding,
    read_agent_workspace_binding,
    write_workspace_binding,
)

logger = logging.getLogger(__name__)

PROJECT_CHAT_COMPLETED_EVENTS = {
    "response.completed",
    "chat:done",
    "done",
    "task.done",
    "turn.done",
    "turn.completed",
    "runtime.task.completed",
    "runtime_task.completed",
    "runtime.tasks.completed",
}
PROJECT_CHAT_FAILED_EVENTS = {
    "response.failed",
    "response.incomplete",
    "error",
    "chat:error",
    "failed",
    "task.failed",
    "turn.failed",
    "runtime.task.failed",
    "runtime_task.failed",
    "runtime.tasks.failed",
}


def require_project_execution_environment(
    db: Session,
    *,
    project_id: int | str,
    execution_device_id: str,
) -> None:
    devices = (
        db.query(Kind)
        .join(ResourceMember, Kind.id == ResourceMember.resource_id)
        .filter(
            ResourceMember.resource_type == ResourceType.DEVICE.value,
            ResourceMember.entity_type == "project",
            ResourceMember.entity_id == str(project_id),
            ResourceMember.status == MemberStatus.APPROVED.value,
            Kind.kind == "Device",
            Kind.is_active.is_(True),
        )
        .all()
    )
    if not any(
        runtime_device_route_id(device) == execution_device_id for device in devices
    ):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "Execution environment is not configured in this Project",
        )


PROJECT_CHAT_CANCELLED_EVENTS = {
    "cancelled",
    "canceled",
    "runtime.task.cancelled",
    "runtime_task.cancelled",
    "runtime.tasks.cancelled",
}


def _task_id_filter(column: object, task_id: str | None) -> object:
    """Match a task id in both nullable dev schemas and sentinel schemas."""
    if task_id:
        return column == task_id
    return or_(column.is_(None), column == "")


PROJECT_CHAT_COMPLETED_STATUSES = {"completed", "done", "succeeded", "success", "idle"}
PROJECT_CHAT_FAILED_STATUSES = {"failed", "failure", "error"}
PROJECT_CHAT_CANCELLED_STATUSES = {"cancelled", "canceled"}
PROJECT_CHAT_TERMINAL_RUN_STATUSES = {"completed", "failed", "cancelled", "canceled"}
TASK_AI_STATE_KEY = "ai_state"
TASK_AI_RUNNING_LEASE_SECONDS = 10 * 60
EXECUTION_STATE_KEY = "execution_state"
EXECUTION_UPDATED_AT_KEY = "execution_updated_at"
PENDING_LOOP_ITEM_CHANGES_KEY = "project_chat_pending_loop_item_changes"
_EXECUTION_STATE_FROM_AI_STATUS = {
    "running": "running",
    "completed": "completed",
    "failed": "failed",
    "cancelled": "cancelled",
    "canceled": "cancelled",
}
BOT_VISIBILITY_KEY = "visibility"
BOT_EXECUTION_ENVIRONMENT_KEY = "execution_environment"
BOT_EXECUTION_MODE_KEY = "execution_mode"
BOT_CAPABILITY_MODE_KEY = "capability_mode"
BOT_MAX_CONCURRENT_EXECUTIONS_KEY = "max_concurrent_executions"
BOT_WORKSPACE_POLICY_KEY = "workspace_policy"
BOT_RUNTIME_KEY = "runtime"
BOT_WEGENT_TEAM_ID_KEY = "wegent_team_id"
BOT_RUNTIME_PROFILE_ID_KEY = "default_runtime_profile_id"
BOT_PLUGINS_KEY = "plugins"
BOT_ADDITIONAL_SKILLS_KEY = "additional_skills"
BOT_MCP_SERVERS_KEY = "mcp_servers"
BOT_DEFAULT_VISIBILITY = "public"
BOT_DEFAULT_EXECUTION_ENVIRONMENT = "local"
BOT_DEFAULT_EXECUTION_MODE = "auto"
BOT_DEFAULT_CAPABILITY_MODE = "follow_device"
BOT_DEFAULT_MAX_CONCURRENT_EXECUTIONS = 1
BOT_DEFAULT_WORKSPACE_POLICY = "project"
BOT_ADMIN_ROLES = {BaseRole.Owner, BaseRole.Maintainer}


def bot_runtime(row: ProjectChatAgent) -> str:
    """Read one explicitly persisted project-agent runtime."""

    metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
    runtime = metadata.get(BOT_RUNTIME_KEY)
    if runtime not in {"codex", "claude_code", "acp", "wegent", "external"}:
        raise ValueError(f"Project chat agent '{row.id}' has no valid runtime")
    return runtime


def bot_max_concurrent_executions(row: ProjectChatAgent) -> int:
    metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
    value = metadata.get(BOT_MAX_CONCURRENT_EXECUTIONS_KEY)
    if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 20:
        return value
    return BOT_DEFAULT_MAX_CONCURRENT_EXECUTIONS


def bot_workspace_policy(row: ProjectChatAgent) -> str:
    metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
    value = metadata.get(BOT_WORKSPACE_POLICY_KEY)
    return (
        value if value in {"project", "git_worktree"} else BOT_DEFAULT_WORKSPACE_POLICY
    )


def bot_config(row: ProjectChatAgent) -> dict[str, object]:
    """Read the robot configuration stored in the single-table metadata JSON."""

    metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
    capability_mode = metadata.get(BOT_CAPABILITY_MODE_KEY)
    if capability_mode not in {"follow_device", "manual"}:
        has_manual_capabilities = bool(
            metadata.get("model")
            or metadata.get(BOT_PLUGINS_KEY)
            or metadata.get(BOT_ADDITIONAL_SKILLS_KEY)
            or metadata.get(BOT_MCP_SERVERS_KEY)
        )
        capability_mode = "manual" if has_manual_capabilities else "follow_device"
    return {
        "runtime": bot_runtime(row),
        "wegent_team_id": metadata.get(BOT_WEGENT_TEAM_ID_KEY),
        "visibility": (
            metadata.get("visibility")
            if metadata.get("visibility") in {"public", "creator_admin", "private"}
            else BOT_DEFAULT_VISIBILITY
        ),
        "execution_environment": metadata.get(
            BOT_EXECUTION_ENVIRONMENT_KEY, BOT_DEFAULT_EXECUTION_ENVIRONMENT
        ),
        "execution_mode": metadata.get(
            BOT_EXECUTION_MODE_KEY, BOT_DEFAULT_EXECUTION_MODE
        ),
        "capability_mode": capability_mode,
        "execution_device_id": row.device_id,
        "permission_migration_reason": metadata.get("permission_migration_reason"),
        "routing_configuration_required": metadata.get(
            "routing_configuration_required", False
        ),
        "execution_policy": metadata.get("execution_policy"),
        "model_policy": metadata.get("model_policy"),
        "default_runtime_profile_id": metadata.get(BOT_RUNTIME_PROFILE_ID_KEY),
        "plugins": metadata.get(BOT_PLUGINS_KEY, []),
        "additional_skills": metadata.get(BOT_ADDITIONAL_SKILLS_KEY, []),
        "mcp_servers": metadata.get(BOT_MCP_SERVERS_KEY, {}),
        "model": metadata.get("model"),
        "model_type": metadata.get("model_type"),
        "model_options": metadata.get("model_options", {}),
        "system_prompt": metadata.get("system_prompt", ""),
        "max_concurrent_executions": bot_max_concurrent_executions(row),
        "workspace_policy": bot_workspace_policy(row),
    }


@execution_resource_scope()
def compiled_bot_config(
    db: Session,
    row: ProjectChatAgent,
    *,
    execution_user_id: int | None = None,
) -> dict[str, object]:
    """Compile a project Agent binding into its current execution contract.

    A project binding stores only the referenced Team identity. Solo Teams backed
    by a native execution tool Shell execute on the Project Runtime, while
    every other Team keeps the managed Wegent execution path.
    """

    config = bot_config(row)
    if config.get("routing_configuration_required"):
        from app.services.runner_routing import routing_error

        raise routing_error(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Review the migrated agent's environment and model policies",
        )

    if config["runtime"] != "wegent":
        if "teamRef" not in (row.metadata_json or {}):
            return config
        from app.services.project_agent_teams import project_team_config

        return project_team_config(db, row, config)

    team_id = config.get("wegent_team_id")
    if not isinstance(team_id, int):
        return config

    binding_user_id = int(row.created_by_user_id or execution_user_id or 0)
    from app.services.execution.team_readiness import (
        validate_team_execution_readiness,
    )
    from app.services.project_automation_domain import wegent_team

    team = wegent_team(db, binding_user_id, team_id, project_id=row.cloud_project_id)
    resolved_execution_user_id = int(execution_user_id or binding_user_id)
    try:
        validate_team_execution_readiness(
            db,
            team=team,
            execution_user_id=resolved_execution_user_id,
        )
        team_crd = Team.model_validate(team.json)
    except ValueError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            f"Wegent Team is not runnable: {exc}",
        ) from exc

    members = team_crd.spec.members
    if team_crd.spec.collaborationModel != "solo" or len(members) != 1:
        return config

    member = members[0]
    from app.services.readers import KindType, kindReader

    bot = kindReader.get_by_name_and_namespace(
        db,
        team.user_id,
        KindType.BOT,
        member.botRef.namespace,
        member.botRef.name,
    )
    if bot is None:
        return config
    bot_crd = Bot.model_validate(bot.json)
    shell = kindReader.get_by_name_and_namespace(
        db,
        team.user_id,
        KindType.SHELL,
        bot_crd.spec.shellRef.namespace,
        bot_crd.spec.shellRef.name,
    )
    if shell is None:
        return config
    shell_type = Shell.model_validate(shell.json).spec.shellType
    from app.services.project_agent_teams import SHELL_TO_RUNTIME

    native_runtime = SHELL_TO_RUNTIME.get(shell_type)
    if native_runtime is None:
        return config

    ghost_chain = load_ghost_chain(
        db,
        owner_user_id=team.user_id,
        ghost_ref=bot_crd.spec.ghostRef,
    )
    if not ghost_chain:
        return config
    own_ghost_crd = ghost_chain[-1][1]
    capability_chain = (
        ghost_chain if bot_crd.spec.capability_mode != "follow_device" else []
    )
    merged_capabilities = merge_ghost_capabilities(capability_chain)

    from app.services.chat.config.model_resolver import resolve_model_name_for_bot

    if bot_crd.spec.routing_configuration_required:
        from app.services.runner_routing import routing_error

        raise routing_error(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Review the migrated agent's environment and model policies",
        )
    policy_model = (
        bot_crd.spec.model_policy.model if bot_crd.spec.model_policy else None
    )
    cloud_ref = (
        policy_model.cloud_model
        if policy_model and policy_model.source == "cloud"
        else None
    )
    model_name = (
        (cloud_ref.name if cloud_ref else policy_model.model_id if policy_model else "")
        if bot_crd.spec.execution_policy
        else resolve_model_name_for_bot(db, bot, resolved_execution_user_id)
    )
    model_kind = None
    if not bot_crd.spec.execution_policy and bot_crd.spec.modelRef is not None:
        model_kind = kindReader.get_by_name_and_namespace(
            db,
            resolved_execution_user_id,
            KindType.MODEL,
            bot_crd.spec.modelRef.namespace,
            bot_crd.spec.modelRef.name,
        )
    if cloud_ref is not None:
        model_type = cloud_ref.type
    elif model_kind is None:
        model_type = "runtime"
    elif model_kind.user_id == 0:
        model_type = "public"
    elif model_kind.namespace == "default":
        model_type = "user"
    else:
        model_type = "group"

    model_options: dict[str, str] = {}
    if model_kind is not None or cloud_ref is not None:
        from app.services.runtime_profiles import (
            CLOUD_MODEL_NAMESPACE_OPTION,
            CLOUD_MODEL_RESOURCE_USER_ID_OPTION,
        )

        model_options = {
            CLOUD_MODEL_NAMESPACE_OPTION: (
                cloud_ref.namespace if cloud_ref else model_kind.namespace
            ),
            CLOUD_MODEL_RESOURCE_USER_ID_OPTION: str(
                cloud_ref.resource_user_id if cloud_ref else model_kind.user_id
            ),
        }

    additional_skills = [
        {
            "name": name,
            "namespace": (
                merged_capabilities.skill_refs[name].namespace
                if name in merged_capabilities.skill_refs
                else merged_capabilities.skill_namespaces[name]
            ),
        }
        for name in merged_capabilities.skills
    ]
    prompt_parts = [own_ghost_crd.spec.systemPrompt.strip()]
    if member.prompt:
        prompt_parts.append(member.prompt)
    system_prompt = "\n\n".join(part for part in prompt_parts if part)
    if system_prompt:
        system_prompt = f"<base_prompt>\n{system_prompt}\n</base_prompt>"
    return {
        **config,
        "runtime": native_runtime,
        "execution_policy": (
            bot_crd.spec.execution_policy.model_dump()
            if bot_crd.spec.execution_policy
            else config.get("execution_policy")
        ),
        "model_policy": (
            bot_crd.spec.model_policy.model_dump()
            if bot_crd.spec.model_policy
            else config.get("model_policy")
        ),
        "model": model_name,
        "model_type": model_type,
        "model_options": model_options,
        "system_prompt": system_prompt,
        "additional_skills": additional_skills,
        "mcp_servers": dict(merged_capabilities.mcp_servers),
    }


@dataclass(frozen=True)
class ProjectChatWriteResult:
    message: ProjectChatMessageView
    created: bool


@dataclass(frozen=True)
class ReplyContext:
    """The validated reply target of one comment, and its excerpt."""

    reply_to_message_id: str | None = None
    root_message_id: str | None = None
    preview: str | None = None


class ProjectChatService:
    @staticmethod
    def _queue_task_status_change(
        db: Session,
        task: LoopItem,
        previous_status: str,
        row: ProjectChatMessage,
    ) -> None:
        from app.services.project_internal_events import queue_issue_status_changed

        queue_issue_status_changed(
            db,
            item=task,
            previous_status=previous_status,
            automation_run_id=(row.metadata_json or {}).get("automation_run_id"),
        )

    @staticmethod
    def _queue_loop_item_change(db: Session, item: LoopItem) -> None:
        pending = db.info.setdefault(PENDING_LOOP_ITEM_CHANGES_KEY, set())
        pending.add(item.id)

    def _commit(self, db: Session) -> None:
        pending = set(db.info.pop(PENDING_LOOP_ITEM_CHANGES_KEY, set()))
        db.commit()
        for item_id in pending:
            item = db.get(LoopItem, item_id)
            if item is not None:
                publish_loop_item_changed(
                    db,
                    item=item,
                    reason="project_chat",
                    actor_user_id=0,
                )

    """Read and append messages in a project's single shared chat."""

    def list_agents(
        self,
        db: Session,
        *,
        user_id: int,
        project_id: str,
        include_archived: bool = False,
    ) -> list[ProjectChatAgentView]:
        access = require_cloud_project_role(db, project_id, user_id, BaseRole.Viewer)
        return self.list_agents_for_access(
            db, access, user_id=user_id, include_archived=include_archived
        )

    def list_agents_for_access(
        self,
        db: Session,
        access: CloudProjectAccess,
        *,
        user_id: int,
        include_archived: bool = False,
    ) -> list[ProjectChatAgentView]:
        if include_archived and not has_permission(access.role, BaseRole.Maintainer):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Insufficient permission")
        rows = (
            db.query(ProjectChatAgent)
            .filter(
                ProjectChatAgent.cloud_project_id == access.project.id,
                ProjectChatAgent.status.in_(
                    ["active", "archived"] if include_archived else ["active"]
                ),
                loop_datetime_is_unset(ProjectChatAgent.deleted_at),
            )
            .order_by(ProjectChatAgent.created_at.asc())
            .all()
        )
        return [
            self.agent_to_view(
                row, db=db, viewer_user_id=user_id, project_access=access
            )
            for row in rows
            if project_agent_visible(row, user_id)
        ]

    def create_agent(
        self,
        db: Session,
        *,
        user_id: int,
        project_id: str,
        request: ProjectChatAgentCreate,
    ) -> ProjectChatAgentView:
        started = time.perf_counter()
        project = self._require_scope(
            db,
            user_id=user_id,
            project_id=project_id,
            task_id=None,
            required_role=BaseRole.Maintainer,
        )
        from app.services.runner_routing import validate_agent_policies

        logger.info(
            "Project Agent creation stage=scope elapsed_ms=%.1f",
            (time.perf_counter() - started) * 1000,
        )
        validate_agent_policies(
            db,
            user_id=user_id,
            project_id=project_id,
            policy=request.execution_policy,
            model_policy=request.model_policy,
            runtime=request.runtime,
        )
        if request.runtime == "wegent":
            logger.info(
                "Project Agent creation stage=policies elapsed_ms=%.1f",
                (time.perf_counter() - started) * 1000,
            )
            self._authorize_team_binding(
                db,
                project,
                user_id,
                request.wegent_team_id,
                request.share_with_workspace,
            )
            from app.services.project_automation_domain import runnable_wegent_team

            logger.info(
                "Project Agent creation stage=authorization elapsed_ms=%.1f",
                (time.perf_counter() - started) * 1000,
            )
            runnable_wegent_team(
                db,
                user_id,
                request.wegent_team_id,
                project_id=project_id,
                require_binding=False,
            )
        elif request.default_runtime_profile_id:
            from app.services.runtime_profiles import runtime_profile_service

            runtime_profile_service.require_owned(
                db, request.default_runtime_profile_id, user_id
            )
        logger.info(
            "Project Agent creation stage=dependencies elapsed_ms=%.1f",
            (time.perf_counter() - started) * 1000,
        )
        workspace_binding = ProjectChatWorkspaceBindingView(
            type="standalone",
            status="ready",
        )
        if request.runtime != "wegent":
            if request.execution_device_id:
                require_project_execution_environment(
                    db,
                    project_id=project.id,
                    execution_device_id=request.execution_device_id,
                )
            workspace_binding = (
                normalize_workspace_binding(
                    db,
                    user_id=user_id,
                    environment=request.execution_environment,
                    execution_device_id=str(request.execution_device_id or ""),
                    binding=request.workspace_binding,
                )
                if request.workspace_binding is not None
                else adapt_legacy_workspace_binding(
                    db,
                    user_id=user_id,
                    environment=request.execution_environment,
                    execution_device_id=str(request.execution_device_id or ""),
                    local_project_id=request.local_project_id,
                )
            )
            if workspace_binding.status != "ready":
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    "Historical project binding is ambiguous; select an exact workspace",
                )
        metadata = {
            "runtime": request.runtime,
            BOT_WEGENT_TEAM_ID_KEY: request.wegent_team_id,
            "model": request.model,
            "model_type": request.model_type,
            "model_options": request.model_options,
            "system_prompt": request.system_prompt,
            BOT_CAPABILITY_MODE_KEY: request.capability_mode,
            "execution_policy": (
                request.execution_policy.model_dump()
                if request.execution_policy
                else None
            ),
            "model_policy": (
                request.model_policy.model_dump() if request.model_policy else None
            ),
            BOT_VISIBILITY_KEY: request.visibility,
            BOT_EXECUTION_ENVIRONMENT_KEY: request.execution_environment,
            BOT_EXECUTION_MODE_KEY: request.execution_mode,
            BOT_MAX_CONCURRENT_EXECUTIONS_KEY: request.max_concurrent_executions,
            BOT_WORKSPACE_POLICY_KEY: request.workspace_policy,
            BOT_RUNTIME_PROFILE_ID_KEY: request.default_runtime_profile_id,
            BOT_PLUGINS_KEY: [
                plugin.model_dump(by_alias=True) for plugin in request.plugins
            ],
            BOT_ADDITIONAL_SKILLS_KEY: [
                skill.model_dump(by_alias=True) for skill in request.additional_skills
            ],
            BOT_MCP_SERVERS_KEY: request.mcp_servers,
        }
        if request.runtime != "wegent":
            metadata = write_workspace_binding(metadata, workspace_binding)
        row = ProjectChatAgent(
            cloud_project_id=project_id,
            title=request.name,
            name=request.name,
            created_by_user_id=user_id,
            updated_by_user_id=user_id,
            status="active",
            description=request.capability_description.strip(),
            device_id=(
                request.execution_device_id if request.runtime != "wegent" else None
            ),
            local_project_id=(
                workspace_binding.project_id if request.runtime != "wegent" else None
            ),
            metadata_json=metadata,
        )
        row.metadata_json = {
            **(row.metadata_json or metadata),
            "authorization_version": 2,
        }
        db.add(row)
        db.flush()
        logger.info(
            "Project Agent creation stage=flushed elapsed_ms=%.1f",
            (time.perf_counter() - started) * 1000,
        )
        if request.runtime != "wegent":
            from app.services.collaboration_permissions import (
                collaboration_permission_service,
            )

            collaboration_permission_service.share_project_agent(
                db, project, row, user_id
            )
        self._commit(db)
        db.refresh(row)
        logger.info(
            "Project Agent creation stage=persisted elapsed_ms=%.1f",
            (time.perf_counter() - started) * 1000,
        )
        result = self.agent_to_view(row, db=db, viewer_user_id=user_id)
        logger.info(
            "Project Agent creation stage=view elapsed_ms=%.1f",
            (time.perf_counter() - started) * 1000,
        )
        return result

    def update_agent(
        self,
        db: Session,
        *,
        user_id: int,
        project_id: str,
        agent_id: str,
        request: ProjectChatAgentUpdate,
    ) -> ProjectChatAgentView:
        require_cloud_project_role(db, project_id, user_id, BaseRole.Maintainer)
        row = self._agent_row(db, project_id=project_id, agent_id=agent_id)
        require_project_agent_visibility(row, user_id)
        if row.version != request.version:
            raise HTTPException(status.HTTP_409_CONFLICT, "Project chat AI changed")
        if (
            row.created_by_user_id != user_id
            and not can_edit_project_definition(db, row, user_id)
            and self._changes_executable_agent_configuration(request)
        ):
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "Only the Agent creator can change executable configuration",
            )
        if request.name is not None:
            row.name = request.name
            row.title = request.name
        metadata = dict(row.metadata_json or {})
        current_runtime = bot_runtime(row)
        if current_runtime == "external" and request.model_fields_set - {
            "version",
            "name",
            "status",
        }:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "External agents use their own connection settings",
            )
        runtime = request.runtime or current_runtime
        team_id = (
            request.wegent_team_id
            if "wegent_team_id" in request.model_fields_set
            else metadata.get(BOT_WEGENT_TEAM_ID_KEY)
        )
        if runtime == "wegent" and request.status != "archived":
            from app.services.project_automation_domain import runnable_wegent_team

            project = db.get(CloudProject, project_id)
            self._authorize_team_binding(
                db, project, user_id, team_id, request.share_with_workspace
            )
            runnable_wegent_team(
                db,
                user_id,
                team_id,
                project_id=project_id,
                require_binding=False,
            )
            row.device_id = None
            row.local_project_id = None
            metadata[BOT_RUNTIME_PROFILE_ID_KEY] = None
            metadata.pop(WORKSPACE_BINDING_METADATA_KEY, None)
        metadata[BOT_RUNTIME_KEY] = runtime
        metadata[BOT_WEGENT_TEAM_ID_KEY] = team_id if runtime == "wegent" else None
        if "default_runtime_profile_id" in request.model_fields_set:
            profile_id = request.default_runtime_profile_id
            if profile_id is not None:
                from app.services.runtime_profiles import runtime_profile_service

                runtime_profile_service.require_owned(
                    db, profile_id, row.created_by_user_id or user_id
                )
            metadata[BOT_RUNTIME_PROFILE_ID_KEY] = profile_id
        if request.system_prompt is not None:
            metadata["system_prompt"] = request.system_prompt
        if request.plugins is not None:
            metadata[BOT_PLUGINS_KEY] = [
                plugin.model_dump(by_alias=True) for plugin in request.plugins
            ]
        if request.additional_skills is not None:
            metadata[BOT_ADDITIONAL_SKILLS_KEY] = [
                skill.model_dump(by_alias=True) for skill in request.additional_skills
            ]
        if request.mcp_servers is not None:
            metadata[BOT_MCP_SERVERS_KEY] = preserve_redacted_mcp_servers(
                metadata.get(BOT_MCP_SERVERS_KEY) or {},
                request.mcp_servers,
                is_creator=row.created_by_user_id == user_id,
            )
        if request.capability_description is not None:
            row.description = request.capability_description.strip()
        for field in ("execution_policy", "model_policy"):
            if field in request.model_fields_set:
                value = getattr(request, field)
                metadata[field] = value.model_dump() if value else None
        if {"execution_policy", "model_policy"} & request.model_fields_set:
            if not metadata.get("execution_policy") or not metadata.get("model_policy"):
                raise HTTPException(
                    422, "Environment and model policies must be configured together"
                )
            metadata.pop("routing_configuration_required", None)
            from app.schemas.runner_routing import ExecutionPolicy, ModelPolicy
            from app.services.runner_routing import validate_agent_policies

            validate_agent_policies(
                db,
                user_id=user_id,
                project_id=project_id,
                policy=ExecutionPolicy.model_validate(metadata["execution_policy"]),
                model_policy=ModelPolicy.model_validate(metadata["model_policy"]),
                runtime=metadata.get("runtime"),
            )
        if request.status == "active" and not metadata.get(BOT_WEGENT_TEAM_ID_KEY):
            from app.services.collaboration_permissions import (
                collaboration_permission_service,
            )

            project = db.get(CloudProject, project_id)
            if request.share_with_workspace:
                collaboration_permission_service.share_project_agent(
                    db, project, row, user_id
                )
            row.status = "active"
            collaboration_permission_service.require_project_agent(
                db, project_id, row.id
            )
            metadata.pop("permission_migration_reason", None)
        if request.status == "active" and metadata.get(BOT_WEGENT_TEAM_ID_KEY):
            project = db.get(CloudProject, project_id)
            self._authorize_team_binding(
                db,
                project,
                user_id,
                metadata[BOT_WEGENT_TEAM_ID_KEY],
                request.share_with_workspace,
            )
            metadata.pop("permission_migration_reason", None)
        if request.capability_mode is not None:
            metadata[BOT_CAPABILITY_MODE_KEY] = request.capability_mode
        if request.visibility is not None:
            metadata[BOT_VISIBILITY_KEY] = request.visibility
        if request.execution_mode is not None:
            metadata[BOT_EXECUTION_MODE_KEY] = request.execution_mode
        if request.max_concurrent_executions is not None:
            metadata[BOT_MAX_CONCURRENT_EXECUTIONS_KEY] = (
                request.max_concurrent_executions
            )
        if request.workspace_policy is not None:
            metadata[BOT_WORKSPACE_POLICY_KEY] = request.workspace_policy
        if runtime != "wegent":
            if "execution_device_id" in request.model_fields_set:
                row.device_id = request.execution_device_id
            if "model" in request.model_fields_set:
                metadata["model"] = request.model
            if "model_type" in request.model_fields_set:
                metadata["model_type"] = request.model_type
            if "model_options" in request.model_fields_set:
                metadata["model_options"] = request.model_options or {}
            if "execution_environment" in request.model_fields_set:
                metadata[BOT_EXECUTION_ENVIRONMENT_KEY] = request.execution_environment
            environment = str(
                metadata.get(BOT_EXECUTION_ENVIRONMENT_KEY)
                or BOT_DEFAULT_EXECUTION_ENVIRONMENT
            )
            device_id = str(row.device_id or "")
            if device_id:
                require_project_execution_environment(
                    db,
                    project_id=project_id,
                    execution_device_id=device_id,
                )
            if "workspace_binding" in request.model_fields_set:
                binding_input = (
                    request.workspace_binding
                    or ProjectChatWorkspaceBinding(type="standalone")
                )
                binding = normalize_workspace_binding(
                    db,
                    user_id=row.created_by_user_id or user_id,
                    environment=environment,
                    execution_device_id=device_id,
                    binding=binding_input,
                )
            elif "local_project_id" in request.model_fields_set:
                binding = adapt_legacy_workspace_binding(
                    db,
                    user_id=row.created_by_user_id or user_id,
                    environment=environment,
                    execution_device_id=device_id,
                    local_project_id=request.local_project_id,
                )
                if binding.status != "ready":
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_ENTITY,
                        "Historical project binding is ambiguous; select an exact workspace",
                    )
            else:
                raw_binding = metadata.get(WORKSPACE_BINDING_METADATA_KEY)
                if isinstance(raw_binding, dict):
                    binding = normalize_workspace_binding(
                        db,
                        user_id=row.created_by_user_id or user_id,
                        environment=environment,
                        execution_device_id=device_id,
                        binding=ProjectChatWorkspaceBinding.model_validate(raw_binding),
                    )
                else:
                    binding = adapt_legacy_workspace_binding(
                        db,
                        user_id=row.created_by_user_id or user_id,
                        environment=environment,
                        execution_device_id=device_id,
                        local_project_id=row.local_project_id,
                    )
                    if binding.status != "ready":
                        raise HTTPException(
                            status.HTTP_422_UNPROCESSABLE_ENTITY,
                            "Robot workspace must be rebound to the selected device",
                        )
            metadata = write_workspace_binding(metadata, binding)
            row.local_project_id = binding.project_id
        row.metadata_json = metadata
        if request.status is not None:
            row.status = request.status
        row.updated_by_user_id = user_id
        row.version += 1
        db.flush()
        from app.services.collaboration_revocation import (
            revoke_unauthorized_project_work,
        )
        from app.services.loop_item_executions.cancellation import (
            request_execution_cancellations,
        )

        pending = revoke_unauthorized_project_work(db, row.cloud_project_id)
        self._commit(db)
        request_execution_cancellations(pending)
        db.refresh(row)
        return self.agent_to_view(row, db=db, viewer_user_id=user_id)

    def subscribe(
        self,
        db: Session,
        *,
        user_id: int,
        request: ProjectChatSubscribe,
        reconcile_ai_state: bool = True,
    ) -> list[ProjectChatMessageView]:
        self._require_scope(
            db,
            user_id=user_id,
            project_id=request.project_id,
            task_id=request.task_id,
            required_role=BaseRole.Viewer,
        )
        query = db.query(ProjectChatMessage).filter(
            ProjectChatMessage.project_id == request.project_id,
            loop_datetime_is_unset(ProjectChatMessage.deleted_at),
        )
        if request.task_id:
            query = query.filter(
                _task_id_filter(ProjectChatMessage.task_id, request.task_id)
            )
        else:
            query = query.filter(_task_id_filter(ProjectChatMessage.task_id, None))
        if request.after_sequence > 0:
            rows = (
                query.filter(ProjectChatMessage.id > request.after_sequence)
                .order_by(ProjectChatMessage.id.asc())
                .limit(request.limit)
                .all()
            )
        else:
            rows = (
                query.order_by(ProjectChatMessage.id.desc()).limit(request.limit).all()
            )
            rows.reverse()
        reconciled = False
        if reconcile_ai_state:
            for row in rows:
                reconciled = (
                    self._reconcile_ai_run_projection(db, row=row) or reconciled
                )
        if reconciled:
            self._commit(db)
            for row in rows:
                db.refresh(row)
        return [self.to_shared_view(row, db=db, viewer_user_id=user_id) for row in rows]

    def send(
        self,
        db: Session,
        *,
        user_id: int,
        user_name: str,
        request: ProjectChatSend,
        assistant_source: AssistantPublicationSource | None = None,
        automation_source: AutomationPublicationSource | None = None,
        commit: bool = True,
    ) -> ProjectChatWriteResult:
        if assistant_source is not None and automation_source is not None:
            raise HTTPException(422, "Issue comment has multiple publication sources")
        project = self._require_scope(
            db,
            user_id=user_id,
            project_id=request.project_id,
            task_id=request.task_id,
            required_role=BaseRole.Developer,
        )
        self._validate_comment_mentions(
            db, project, user_id, request.task_id, request.mentions
        )
        assistant_source_binding = self._verified_assistant_source(
            db, user_id=user_id, request=request, source=assistant_source
        )
        automation_publication = self._automation_publication(
            db, user_id=user_id, request=request, source=automation_source
        )
        existing = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.sender_type == "user",
                ProjectChatMessage.sender_id == str(user_id),
                ProjectChatMessage.client_message_id == request.client_message_id,
            )
            .first()
        )
        if existing is not None:
            if existing.project_id != request.project_id or existing.task_id != (
                request.task_id or ""
            ):
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "client_message_id already belongs to another conversation",
                )
            expected_publication = self._assistant_publication(
                assistant_source_binding,
                requires_confirmation=bool(
                    assistant_source and assistant_source.requires_confirmation
                ),
            )
            if (existing.metadata_json or {}).get(
                "assistant_publication"
            ) != expected_publication or (existing.metadata_json or {}).get(
                "automation_publication"
            ) != automation_publication:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "client_message_id has another publication source",
                )
            if (
                assistant_source_binding is not None
                or automation_publication is not None
            ) and existing.content != request.content:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "client_message_id has different publication content",
                )
            return ProjectChatWriteResult(self.to_view(existing, db=db), created=False)

        message_id = str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())
        metadata = {
            "mentions": [
                mention.model_dump(by_alias=True) for mention in request.mentions
            ]
        }
        if assistant_source_binding is not None:
            metadata["assistant_publication"] = self._assistant_publication(
                assistant_source_binding,
                requires_confirmation=assistant_source.requires_confirmation,
            )
        if automation_publication is not None:
            metadata["automation_publication"] = automation_publication
        if request.mentions and all(
            mention.type == "user" for mention in request.mentions
        ):
            metadata["execution_dispatch"] = "comment_only"
        if request.model is not None:
            metadata["model"] = request.model
        reply = self._resolve_reply_context(
            db,
            project_id=request.project_id,
            task_id=request.task_id,
            reply_to_message_id=request.reply_to_message_id,
        )
        if reply.reply_to_message_id:
            from app.services.project_chat.stand_in_replies import (
                stand_in_reply_recipient,
            )

            recipient = stand_in_reply_recipient(db, reply.reply_to_message_id)
            if recipient is not None and not request.mentions:
                request = request.model_copy(
                    update={
                        "mentions": [
                            ProjectChatMention(
                                type="user",
                                id=str(recipient["user_id"]),
                                label=recipient["name"],
                            )
                        ]
                    }
                )
                metadata["mentions"] = [
                    mention.model_dump(by_alias=True) for mention in request.mentions
                ]
                metadata["stand_in_reply_to"] = recipient
                metadata["execution_dispatch"] = "comment_only"
        row = ProjectChatMessage(
            message_id=message_id,
            client_message_id=request.client_message_id,
            project_id=request.project_id,
            task_id=request.task_id or "",
            sender_type="user",
            sender_id=str(user_id),
            sender_name=user_name,
            message_type="text",
            content=request.content,
            metadata_json=metadata,
            reply_to_message_id=reply.reply_to_message_id or "",
            thread_root_message_id=reply.root_message_id or "",
            status="completed",
        )
        db.add(row)
        if request.task_id:
            item = db.get(LoopItem, request.task_id)
        else:
            item = None
        if item is not None and project.task_provider == "local":
            from app.services.project_chat.stand_in_events import enqueue_comment_event

            enqueue_comment_event(
                db,
                project_id=request.project_id,
                issue_id=request.task_id,
                comment_id=message_id,
                sender_type="user",
                metadata=metadata,
            )
        notify_project_chat_mentions(
            db,
            project=project,
            task_id=request.task_id,
            item=item,
            comment_id=message_id,
            actor_user_id=user_id,
            actor_name=user_name,
            content=request.content,
            mentions=request.mentions,
            reply_preview=reply.preview,
        )
        if request.task_id:
            if item is not None:
                item.metadata_json = update_change_request_source(
                    item.metadata_json, f"activity:{row.message_id}", row.content
                )
                item.metadata_json = advance_content_revision(
                    item.metadata_json, actor_user_id=user_id
                )
                item.version += 1
                self._queue_loop_item_change(db, item)
                db.flush()
        if commit:
            self._commit(db)
        else:
            db.flush()
        db.refresh(row)
        return ProjectChatWriteResult(self.to_view(row, db=db), created=True)

    @staticmethod
    def _verified_assistant_source(
        db: Session,
        *,
        user_id: int,
        request: ProjectChatSend,
        source: AssistantPublicationSource | None,
    ) -> LoopItemTaskBinding | None:
        if source is None:
            return None
        from app.services.loop_items.task_bindings import active_task_binding_query

        db.query(LoopItem).filter_by(
            id=request.task_id, cloud_project_id=request.project_id
        ).with_for_update().one()
        binding = active_task_binding_query(
            db,
            user_id=user_id,
            project_id=request.project_id,
            item_id=request.task_id,
            device_id=source.device_id,
            task_id=source.task_id,
            lock=True,
        ).first()
        if binding is None:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN, "Assistant publication source is unavailable"
            )
        return binding

    @staticmethod
    def _automation_publication(
        db: Session,
        *,
        user_id: int,
        request: ProjectChatSend,
        source: AutomationPublicationSource | None,
    ) -> dict | None:
        if source is None:
            return None
        if not request.task_id:
            raise HTTPException(422, "Automation source requires an Issue")
        device = resolve_owned_device_alias(
            db, user_id=user_id, device_id=source.device_id
        )
        if device is None:
            raise HTTPException(403, "Automation publication source is unavailable")
        # Scope authorization has already run against the target Issue. This
        # marker classifies an owned-device publication, not a bound task.
        # The owner-only return address is verified against local Runtime state
        # by the receiving Executor before any continuation.
        return {
            "device_owned": True,
            "owner_user_id": user_id,
            "device_record_id": device.id,
            "device_id": source.device_id,
            "task_id": source.task_id,
        }

    @staticmethod
    def _assistant_publication(
        binding: LoopItemTaskBinding | None, *, requires_confirmation: bool = False
    ) -> dict | None:
        if binding is None:
            return None
        return {
            "verified": not requires_confirmation,
            **({"source_verified": True} if requires_confirmation else {}),
            "published_by": "ai" if requires_confirmation else "human",
            "binding_id": binding.id,
            "device_id": binding.device_id,
            "task_id": binding.task_id,
        }

    def _resolve_reply_context(
        self,
        db: Session,
        *,
        project_id: str,
        task_id: str | None,
        reply_to_message_id: str | None,
    ) -> ReplyContext:
        """Validate a one-level reply target and resolve its thread root.

        The reply target must live in the same project/task thread. The root is
        the target's own root (or the target itself when it is a top-level
        comment), so every message in one card shares the same session root.
        """
        if not reply_to_message_id:
            return ReplyContext()
        target = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.message_id == reply_to_message_id,
                ProjectChatMessage.project_id == project_id,
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .first()
        )
        if target is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                "reply target message not found",
            )
        if (task_id or "") != (target.task_id or ""):
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "reply target belongs to a different task thread",
            )
        return ReplyContext(
            reply_to_message_id=reply_to_message_id,
            root_message_id=target.thread_root_message_id or target.message_id,
            preview=comment_preview(target.content),
        )

    def start_agent_response(
        self,
        db: Session,
        *,
        user_id: int,
        request: ProjectChatAgentStart,
    ) -> ProjectChatMessageView:
        project = self._require_scope(
            db,
            user_id=user_id,
            project_id=request.project_id,
            task_id=request.task_id,
            required_role=BaseRole.Developer,
        )
        self._require_task_execution(db, user_id, project, request.task_id)
        configured_agent = self._agent_row(
            db,
            project_id=request.project_id,
            agent_id=request.agent_id,
            active_only=True,
        )
        require_project_agent_visibility(configured_agent, user_id)
        trigger = None
        if request.trigger_message_id:
            trigger = (
                db.query(ProjectChatMessage)
                .filter(
                    ProjectChatMessage.message_id == request.trigger_message_id,
                    ProjectChatMessage.project_id == request.project_id,
                    _task_id_filter(ProjectChatMessage.task_id, request.task_id),
                    ProjectChatMessage.sender_type == "user",
                    loop_datetime_is_unset(ProjectChatMessage.deleted_at),
                )
                .first()
            )
            if trigger is None:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "AI response must be attached to its project chat message",
                )
        existing = self._agent_response_for_runtime(
            db,
            trigger_message_id=request.trigger_message_id,
            agent_id=request.agent_id,
            runtime_device_id=request.runtime_device_id,
            runtime_task_id=request.runtime_task_id,
        )
        if existing:
            if existing.status == "streaming":
                self._set_task_ai_state(
                    db,
                    row=existing,
                    trigger=trigger,
                    agent=configured_agent,
                    status_value="running",
                    prompt=request.prompt,
                    user_id=user_id,
                )
                self._commit(db)
            db.refresh(existing)
            return self.to_view(existing, db=db)
        message_id = str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())
        run_id = str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())
        metadata = {
            "run_id": run_id,
            "run_status": "running",
            "auto_retry": request.auto_retry,
            "started_by_user_id": user_id,
        }
        if request.model is not None:
            metadata["model"] = request.model
        row = ProjectChatMessage(
            message_id=message_id,
            # The client_message_id unique index covers (sender_type,
            # sender_id, client_message_id). An empty value would collide for
            # every queue-dispatched run of the same robot (no user trigger),
            # so server-created agent messages use the unique message id.
            client_message_id=message_id,
            runtime_activity_key=self._runtime_activity_key(
                request.runtime_device_id or "",
                request.runtime_task_id or "",
                request.trigger_message_id or "",
            ),
            project_id=request.project_id,
            task_id=request.task_id or "",
            sender_type="agent",
            sender_id=request.agent_id,
            sender_name=str(configured_agent.title or configured_agent.name),
            message_type="agent_chunk",
            content="",
            metadata_json=metadata,
            trigger_message_id=request.trigger_message_id or "",
            reply_to_message_id=trigger.message_id if trigger else "",
            thread_root_message_id=(
                (trigger.thread_root_message_id or trigger.message_id)
                if trigger
                else ""
            ),
            agent_id=request.agent_id,
            runtime_device_id=request.runtime_device_id or "",
            runtime_task_id=request.runtime_task_id or "",
            status="streaming",
        )
        try:
            db.add(row)
            self._set_task_ai_state(
                db,
                row=row,
                trigger=trigger,
                agent=configured_agent,
                status_value="running",
                prompt=request.prompt,
                user_id=user_id,
            )
            self._commit(db)
        except IntegrityError:
            # A concurrent opener (runtime event upsert vs transport start
            # report) inserted the activity message first. Reuse it instead of
            # leaving a duplicate streaming comment behind.
            db.rollback()
            existing = self._agent_response_for_runtime(
                db,
                trigger_message_id=request.trigger_message_id,
                agent_id=request.agent_id,
                runtime_device_id=request.runtime_device_id,
                runtime_task_id=request.runtime_task_id,
            )
            if existing is None:
                raise
            db.refresh(existing)
            return self.to_view(existing, db=db)
        db.refresh(row)
        return self.to_view(row, db=db)

    @staticmethod
    def _runtime_activity_key(
        runtime_device_id: str, runtime_task_id: str, trigger_message_id: str
    ) -> str | None:
        """Stable activity identity for the unique per-run comment index."""

        if not runtime_device_id or not runtime_task_id:
            return None
        identity = "\0".join(
            (runtime_device_id, runtime_task_id, trigger_message_id or "")
        )
        return hashlib.sha256(identity.encode("utf-8")).hexdigest()

    def project_runtime_event(
        self,
        db: Session,
        *,
        device_id: str,
        runtime_task_id: str,
        event_name: str,
        payload: dict,
        owner_user_id: int | None = None,
        accepted_terminal: bool = False,
    ) -> tuple[ProjectChatMessageView, str] | None:
        from app.services.project_chat.execution_snapshot import runtime_event_sequence
        from app.services.runtime_event_context import (
            runtime_event_is_private_discussion,
        )

        if runtime_event_is_private_discussion(payload):
            return None

        sequence = runtime_event_sequence(payload)
        identities = [device_id]
        if owner_user_id is not None and record_id_from_route(device_id):
            device = resolve_owned_device_alias(
                db, user_id=owner_user_id, device_id=device_id
            )
            if device is None:
                return None
            # App events use the record route while local TaskBindings use the
            # installation's appDeviceId. Both identify this owned Runtime.
            identities = device_identity_ids(device)
        data = payload.get("data")
        data = data if isinstance(data, dict) else {}
        turn_id = self._runtime_turn_id(payload)
        if event_name == "response.completed":
            from app.services.project_chat.execution_snapshot import (
                can_restore_reconciled_completion,
                completed_activity_for_turn,
                runtime_event_client_message_id,
            )

            completed = completed_activity_for_turn(
                db,
                device_ids=identities,
                task_id=runtime_task_id,
                turn_id=turn_id,
                client_user_message_id=runtime_event_client_message_id(payload),
                lock=False,
                completed_only=False,
            )
            execution = None
            if completed is not None:
                # Discover by identity, then read current state under the root
                # and activity locks. A REPEATABLE READ snapshot may predate
                # history's terminal commit and still show this row streaming.
                execution = self._execution_for_completed_activity(db, completed)
                if (
                    "execution_id" in (completed.metadata_json or {})
                    and execution is None
                ):
                    return None
                db.refresh(completed, with_for_update=True)
                if completed.status != "completed":
                    completed = None
            if completed is None:
                from app.services.loop_item_executions.service import (
                    loop_item_execution_service,
                )

                completed = loop_item_execution_service.reconciled_activity_for_runtime(
                    db,
                    runtime_device_id=device_id,
                    runtime_task_id=runtime_task_id,
                    turn_id=turn_id,
                    owner_user_id=owner_user_id,
                )
                if completed is not None:
                    execution = self._execution_for_completed_activity(db, completed)
            if completed is not None:
                if (
                    "execution_id" in (completed.metadata_json or {})
                    and execution is None
                ):
                    return None
                if (
                    execution is not None
                    and not accepted_terminal
                    and not can_restore_reconciled_completion(
                        db,
                        execution=execution,
                        event_name=event_name,
                        payload=payload,
                        activity=completed,
                    )
                ):
                    return None
                if execution is None or accepted_terminal:
                    if execution is not None:
                        db.refresh(execution, with_for_update=True)
                    current = completed_activity_for_turn(
                        db,
                        device_ids=identities,
                        task_id=runtime_task_id,
                        turn_id=turn_id,
                        client_user_message_id=runtime_event_client_message_id(payload),
                    )
                    if current is None or current.id != completed.id:
                        return None
                    completed = current
                # The aggregate already records an elected terminal event's
                # sequence before this same event projects its final text.
                if self._runtime_event_is_stale(
                    completed, sequence, allow_equal=accepted_terminal
                ):
                    return None
                # History reports outcomes without text. A delayed final event
                # must still save its full content without replaying workflow.
                content = self._project_chat_final_text(data, payload)
                logger.info(
                    "[ProjectChat] Late final content repair message=%s execution=%s "
                    "accepted_terminal=%s content_present=%s content_length=%s "
                    "incoming_sequence=%s last_sequence=%s",
                    completed.message_id,
                    execution.id if execution is not None else None,
                    accepted_terminal,
                    content is not None,
                    len(content) if content is not None else 0,
                    runtime_event_sequence(payload),
                    execution.last_event_seq if execution is not None else None,
                )
                if content is not None:
                    completed.content = content
                    if turn_id:
                        completed.metadata_json = {
                            **dict(completed.metadata_json or {}),
                            "runtime_turn_id": turn_id,
                        }
                    self._index_activity_change_requests(db, completed)
                    if (
                        execution is not None
                        and sequence is not None
                        and sequence > execution.last_event_seq
                    ):
                        execution.last_event_seq = sequence
                elif execution is not None and not accepted_terminal:
                    return None
                self._record_runtime_sequence(completed, sequence)
                self._commit(db)
                db.refresh(completed)
                return self.to_view(completed, db=db), "snapshot"
        row = self._streaming_activity_for_runtime(
            db, device_id, runtime_task_id, device_ids=identities
        )
        if row is None:
            row = self._open_activity_from_execution(
                db,
                runtime_device_id=device_id,
                runtime_task_id=runtime_task_id,
                device_ids=identities,
                owner_user_id=owner_user_id,
            )
        if row is None:
            return None
        if self._runtime_event_is_stale(row, sequence):
            return None
        if self._project_automation_activity_is_terminal(db, row):
            logger.info(
                "[ProjectChat] Runtime event ignored for terminal automation run: "
                "event=%s message_id=%s runtime_device_id=%s runtime_task_id=%s",
                event_name,
                row.message_id,
                device_id,
                runtime_task_id,
            )
            return None
        if "subagent" in event_name or any(
            key in data for key in ("subagent_name", "subagentName", "executor_name")
        ):
            return self._handle_subagent_runtime_event(
                db, parent=row, data=data, sequence=sequence
            )
        terminal_status = self._project_chat_terminal_status(event_name, payload, data)
        human_request_id = (row.metadata_json or {}).get("human_request_id")
        if human_request_id:
            from app.services.project_chat.execution_snapshot import (
                runtime_event_client_message_id,
            )
            from app.services.project_chat.human_requests import settle_reply

            if runtime_event_client_message_id(payload) == row.trigger_message_id:
                settle_reply(
                    db,
                    issue_id=row.task_id,
                    request_id=human_request_id,
                    message_id=row.trigger_message_id,
                )
        self._update_project_automation_run(db, row, terminal_status, event_name)
        if terminal_status is not None:
            logger.info(
                "[ProjectChat] Runtime terminal event matched: "
                "event=%s status=%s project_id=%s task_id=%s "
                "message_id=%s runtime_device_id=%s runtime_task_id=%s",
                event_name,
                terminal_status,
                row.project_id,
                row.task_id,
                row.message_id,
                device_id,
                runtime_task_id,
            )
        if event_name in {"response.output_text.delta", "response.refusal.delta"}:
            delta = data.get("delta")
            if not isinstance(delta, str) or not delta:
                return None
            # The database is the reconnect source of truth.  Persist every delta
            # before broadcasting it, so a browser refresh cannot lose streamed text.
            row.content = f"{row.content}{delta}"
            self._set_task_ai_state(
                db,
                row=row,
                trigger=None,
                agent=None,
                status_value="running",
            )
            self._record_runtime_sequence(row, sequence)
            self._commit(db)
            db.refresh(row)
            return (
                self.to_view(row, db=db).model_copy(
                    update={
                        "content": delta,
                        "metadata": {**row.metadata_json, "contentMode": "delta"},
                    }
                ),
                "delta",
            )
        elif event_name == "response.output_text.done":
            snapshot = data.get("text") or data.get("value") or data.get("output_text")
            if isinstance(snapshot, str):
                row.content = snapshot
        elif event_name in {"response.created", "response.in_progress"}:
            row.status = "streaming"
            metadata = dict(row.metadata_json or {})
            metadata["run_status"] = "running"
            row.metadata_json = metadata
        elif terminal_status == "completed":
            self._finish_activity(
                db,
                row,
                status_value="completed",
                content=self._project_chat_final_text(data, payload),
                error=None,
            )
        elif terminal_status == "failed":
            error = data.get("error") or payload.get("error")
            self._finish_activity(
                db,
                row,
                status_value="failed",
                content=error,
                error=error,
            )
        elif terminal_status == "cancelled":
            error = data.get("error") or payload.get("error")
            self._finish_activity(
                db,
                row,
                status_value="cancelled",
                content=error or "AI execution was cancelled.",
                error=error,
            )
        else:
            return None
        self._record_runtime_sequence(row, sequence)
        self._commit(db)
        db.refresh(row)
        return self.to_view(row, db=db), "snapshot"

    @staticmethod
    def _runtime_event_is_stale(
        row: ProjectChatMessage,
        sequence: int | None,
        *,
        allow_equal: bool = False,
    ) -> bool:
        """Reject replayed events before mutating their durable projection."""
        from app.services.project_chat.execution_snapshot import runtime_event_sequence

        previous = runtime_event_sequence(
            {"eventSeq": (row.metadata_json or {}).get("runtime_event_sequence")}
        )
        return (
            sequence is not None
            and previous is not None
            and (sequence < previous or (sequence == previous and not allow_equal))
        )

    @classmethod
    def _record_runtime_sequence(
        cls, row: ProjectChatMessage, sequence: int | None
    ) -> None:
        """Preserve exact ordering beyond SQL timestamp and JavaScript precision."""
        if (
            sequence is not None
            and sequence > 0
            and not cls._runtime_event_is_stale(row, sequence)
        ):
            row.metadata_json = {
                **dict(row.metadata_json or {}),
                "runtime_event_sequence": str(sequence),
            }

    @staticmethod
    def _execution_for_completed_activity(
        db: Session, activity: ProjectChatMessage
    ) -> LoopItemExecution | None:
        raw_execution_id = (activity.metadata_json or {}).get("execution_id")
        if isinstance(raw_execution_id, bool) or raw_execution_id is None:
            return None
        try:
            execution_id = int(raw_execution_id)
        except (TypeError, ValueError):
            return None
        from app.services.loop_items.locking import lock_existing_issue

        lock_existing_issue(db, activity.task_id)
        return (
            db.query(LoopItemExecution)
            .filter(LoopItemExecution.id == execution_id)
            .populate_existing()
            .with_for_update()
            .one_or_none()
        )

    @staticmethod
    def _project_automation_activity_is_terminal(
        db: Session, row: ProjectChatMessage
    ) -> bool:
        metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
        run_id = metadata.get("automation_run_id")
        if not isinstance(run_id, str) or not run_id:
            return False
        from app.models.delivery import ProjectAutomationRun
        from app.services.project_automation_domain import TERMINAL_RUN_STATUSES

        run = db.get(ProjectAutomationRun, run_id)
        if run is None or run.status not in TERMINAL_RUN_STATUSES:
            return False
        return True

    @staticmethod
    def _update_project_automation_run(
        db: Session,
        row: ProjectChatMessage,
        terminal_status: str | None,
        event_name: str,
    ) -> None:
        metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
        if metadata.get("dispatch_role") in {"manager", "member"}:
            return
        run_id = metadata.get("automation_run_id")
        if not isinstance(run_id, str) or not run_id:
            return
        from app.models.delivery import ProjectAutomationRun

        run = db.get(ProjectAutomationRun, run_id)
        if run is None:
            return
        from app.services.project_automation_domain import TERMINAL_RUN_STATUSES

        if run.status in TERMINAL_RUN_STATUSES:
            return
        if terminal_status == "completed":
            run.status = "succeeded"
        elif terminal_status in {"failed", "cancelled"}:
            run.status = terminal_status
        elif event_name in {"response.created", "response.in_progress"}:
            run.status = "running"
        else:
            return

    @staticmethod
    def _streaming_activity_for_runtime(
        db: Session,
        runtime_device_id: str,
        runtime_task_id: str,
        *,
        device_ids: list[str] | None = None,
    ) -> ProjectChatMessage | None:
        """Return the open streaming AI message for one runtime task."""

        candidate = (
            db.query(ProjectChatMessage.id, ProjectChatMessage.task_id)
            .filter(
                ProjectChatMessage.runtime_device_id.in_(
                    device_ids or [runtime_device_id]
                ),
                ProjectChatMessage.runtime_task_id == runtime_task_id,
                ProjectChatMessage.sender_type == "agent",
                or_(
                    ProjectChatMessage.metadata_json["kind"].as_string().is_(None),
                    ProjectChatMessage.metadata_json["kind"].as_string()
                    != "task_ai_subagent",
                ),
                ProjectChatMessage.status.in_(["pending", "streaming"]),
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .order_by(ProjectChatMessage.id.desc())
            .first()
        )
        if candidate is None:
            return None
        if candidate.task_id:
            # Replies take Issue then message locks; runtime updates use the same order.
            from app.services.loop_items.locking import lock_existing_issue

            lock_existing_issue(db, candidate.task_id)
        # Lock only an existing primary key. A missing Runtime-index lookup
        # otherwise gap-locks unrelated members' first activity inserts.
        return (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.id == candidate.id,
                ProjectChatMessage.status.in_(["pending", "streaming"]),
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .populate_existing()
            .with_for_update()
            .one_or_none()
        )

    def _open_activity_from_execution(
        self,
        db: Session,
        *,
        runtime_device_id: str,
        runtime_task_id: str,
        device_ids: list[str],
        owner_user_id: int | None = None,
    ) -> ProjectChatMessage | None:
        """Open the activity message from the owning execution.

        Runtime events may arrive before the transport reports the created
        task (local App puller), so the write-back path opens the message on
        demand instead of dropping the event. The open stays idempotent.
        """

        from app.services.loop_item_executions.service import (
            loop_item_execution_service,
        )

        execution = loop_item_execution_service.execution_for_runtime(
            db,
            runtime_device_id=runtime_device_id,
            runtime_task_id=runtime_task_id,
            owner_user_id=owner_user_id,
            include_initial_manager=True,
        )
        if execution is None:
            return None
        try:
            loop_item_execution_service.open_execution_activity(
                db,
                execution=execution,
            )
        except Exception:
            logger.exception(
                "[ProjectChat] Activity open on event failed execution=%s",
                execution.id,
            )
        return self._streaming_activity_for_runtime(
            db,
            runtime_device_id,
            runtime_task_id,
            device_ids=device_ids,
        )

    def finish_runtime_activity(
        self,
        db: Session,
        *,
        runtime_device_id: str,
        runtime_task_id: str,
        status_value: str,
        content: object | None,
        error: object | None = None,
    ) -> ProjectChatMessageView | None:
        """Close the streaming activity for a terminal channel report."""

        row = self._streaming_activity_for_runtime(
            db,
            runtime_device_id,
            runtime_task_id,
        )
        if row is None:
            return None
        self._finish_activity(
            db,
            row,
            status_value=status_value,
            content=content,
            error=error,
        )
        self._commit(db)
        db.refresh(row)
        return self.to_view(row, db=db)

    def _finish_activity(
        self,
        db: Session,
        row: ProjectChatMessage,
        *,
        status_value: str,
        content: object | None,
        error: object | None,
    ) -> None:
        """Apply one terminal state to the streaming AI message."""

        if (
            (status_value == "completed" or not row.content)
            and isinstance(content, str)
            and content
        ):
            row.content = content
        row.status = (
            status_value if status_value in {"completed", "cancelled"} else "failed"
        )
        if row.status != "failed":
            row.message_type = "text"
        self._set_task_ai_state(
            db,
            row=row,
            trigger=None,
            agent=None,
            status_value=row.status,
            error=None if row.status == "completed" else error or content,
        )
        if row.status == "completed":
            self._advance_task_to_review(db, row)
        self._index_activity_change_requests(db, row)
        # DB-generated timestamps lose subsecond precision. Record the result
        # after its status transition so the activity preserves causal order.
        self._record_activity_timestamp(row)

    def _index_activity_change_requests(
        self, db: Session, row: ProjectChatMessage
    ) -> None:
        if not row.task_id:
            return
        item = db.get(LoopItem, row.task_id)
        if item is None:
            return
        metadata = update_change_request_source(
            item.metadata_json, f"activity:{row.message_id}", row.content
        )
        if metadata != item.metadata_json:
            item.metadata_json = metadata
            self._queue_loop_item_change(db, item)

    @staticmethod
    def _record_activity_timestamp(row: ProjectChatMessage) -> None:
        row.metadata_json = {
            **(row.metadata_json or {}),
            "activity_at": datetime.now(UTC).isoformat(),
        }

    @staticmethod
    def _project_chat_terminal_status(
        event_name: str, payload: dict, data: dict
    ) -> str | None:
        """Normalize runtime terminal signals to the durable AI-run status."""

        if event_name in PROJECT_CHAT_CANCELLED_EVENTS:
            return "cancelled"
        status_value = (
            data.get("status")
            or data.get("taskStatus")
            or data.get("task_status")
            or payload.get("status")
        )
        if isinstance(status_value, str):
            normalized = status_value.strip().replace("_", "").replace("-", "").lower()
            # Some runtimes report cancellation as response.incomplete plus a
            # CANCELLED status. The explicit runtime state is more precise
            # than the generic incomplete event family.
            if normalized in PROJECT_CHAT_CANCELLED_STATUSES:
                return "cancelled"
        if event_name in PROJECT_CHAT_COMPLETED_EVENTS:
            return "completed"
        if event_name in PROJECT_CHAT_FAILED_EVENTS:
            return "failed"
        if isinstance(status_value, str):
            if normalized in PROJECT_CHAT_COMPLETED_STATUSES:
                return "completed"
            if normalized in PROJECT_CHAT_FAILED_STATUSES:
                return "failed"
        return None

    @staticmethod
    def _runtime_turn_id(payload: dict) -> str | None:
        """Return the Runtime turn identity attached to an event."""
        value = payload.get("subtaskId") or payload.get("subtask_id")
        return value if isinstance(value, str) and value else None

    @staticmethod
    def _project_chat_final_text(data: dict, payload: dict) -> str | None:
        """Extract final assistant text from runtime or Responses API payloads."""

        for source in (data, payload):
            for key in ("value", "text", "content", "output_text"):
                value = source.get(key)
                if isinstance(value, str) and value:
                    return value
            result = source.get("result")
            if isinstance(result, dict):
                for key in ("value", "text", "content", "output_text"):
                    value = result.get(key)
                    if isinstance(value, str) and value:
                        return value

        response = data.get("response")
        if not isinstance(response, dict):
            return None
        texts: list[str] = []
        output = response.get("output")
        if isinstance(output, list):
            for item in output:
                if not isinstance(item, dict):
                    continue
                content = item.get("content")
                if not isinstance(content, list):
                    continue
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    text = part.get("text")
                    if isinstance(text, str) and text:
                        texts.append(text)
        return "".join(texts) if texts else None

    def _handle_subagent_runtime_event(
        self,
        db: Session,
        *,
        parent: ProjectChatMessage,
        data: dict,
        sequence: int | None,
    ) -> tuple[ProjectChatMessageView, str] | None:
        """Expose child-agent work as compact task activity messages."""

        child_name = self._subagent_name(data)
        if not child_name:
            return None

        child_id = self._subagent_identity(data)
        text = self._subagent_text(data) or ""
        subagent_status, message_status = self._subagent_run_status(data)
        if parent.status in PROJECT_CHAT_TERMINAL_RUN_STATUSES:
            message_status = self._normalized_terminal_status(parent.status)
            subagent_status = message_status
        metadata = {
            "kind": "task_ai_subagent",
            "parent_agent_id": parent.agent_id,
            "parent_message_id": parent.message_id,
            "subagent_id": child_id,
            "subagent_name": child_name,
            "subagent_status": subagent_status,
            "run_status": subagent_status,
        }
        existing = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.project_id == parent.project_id,
                ProjectChatMessage.task_id == parent.task_id,
                ProjectChatMessage.trigger_message_id == parent.message_id,
                ProjectChatMessage.agent_id == parent.agent_id,
                ProjectChatMessage.sender_id == f"{parent.agent_id}:{child_id}",
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .first()
        )
        if existing is None:
            message_id = (
                str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())
            )
            existing = ProjectChatMessage(
                message_id=message_id,
                project_id=parent.project_id,
                task_id=parent.task_id,
                sender_type="agent",
                sender_id=f"{parent.agent_id}:{child_id}",
                sender_name=f"{parent.sender_name}.{child_name}",
                message_type="text",
                content=text,
                metadata_json=metadata,
                trigger_message_id=parent.message_id,
                reply_to_message_id=parent.message_id,
                thread_root_message_id=parent.thread_root_message_id
                or parent.message_id,
                agent_id=parent.agent_id,
                runtime_device_id=parent.runtime_device_id or "",
                runtime_task_id=parent.runtime_task_id or "",
                runtime_activity_key=self._runtime_activity_key(
                    parent.runtime_device_id or "",
                    parent.runtime_task_id or "",
                    f"{parent.message_id}:{child_id}",
                ),
                status=message_status,
            )
            db.add(existing)
        else:
            if self._runtime_event_is_stale(existing, sequence):
                return None
            metadata = {**dict(existing.metadata_json or {}), **metadata}
            if existing.status in PROJECT_CHAT_TERMINAL_RUN_STATUSES:
                durable_status = self._normalized_terminal_status(existing.status)
                existing.metadata_json = {
                    **metadata,
                    "subagent_status": durable_status,
                    "run_status": durable_status,
                }
            else:
                if text:
                    existing.content = text
                existing.metadata_json = metadata
                existing.status = message_status
            existing.message_type = "text"
        if existing.status in PROJECT_CHAT_TERMINAL_RUN_STATUSES:
            self._index_activity_change_requests(db, existing)
        self._record_runtime_sequence(existing, sequence)
        self._commit(db)
        db.refresh(existing)
        return self.to_view(existing, db=db), "snapshot"

    @staticmethod
    def _subagent_name(data: dict) -> str | None:
        for key in (
            "subagent_name",
            "subagentName",
            "executor_name",
            "agent_name",
            "name",
        ):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        subagent = data.get("subagent")
        if isinstance(subagent, dict):
            value = subagent.get("name") or subagent.get("title")
            if isinstance(value, str) and value.strip():
                return value.strip()
        return None

    @staticmethod
    def _subagent_identity(data: dict) -> str:
        for key in (
            "subagent_id",
            "subagentId",
            "executor_id",
            "agent_id",
            "id",
        ):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        subagent = data.get("subagent")
        if isinstance(subagent, dict):
            value = subagent.get("id") or subagent.get("name") or subagent.get("title")
            if isinstance(value, str) and value.strip():
                return value.strip()
        return "child"

    @staticmethod
    def _subagent_text(data: dict) -> str | None:
        for key in ("summary", "content", "message", "text", "result"):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return None

    @staticmethod
    def _subagent_run_status(data: dict) -> tuple[str, str]:
        value = data.get("status") or data.get("kind")
        normalized = (
            value.strip().replace("_", "").replace("-", "").lower()
            if isinstance(value, str)
            else ""
        )
        if normalized in {"done", "completed", "taskcomplete"}:
            return "completed", "completed"
        if normalized in {"failed", "error"}:
            return "failed", "failed"
        if normalized in {"interrupted", "cancelled", "canceled", "aborted"}:
            return "cancelled", "cancelled"
        return "running", "streaming"

    @staticmethod
    def _normalized_terminal_status(value: str) -> str:
        return "cancelled" if value == "canceled" else value

    @staticmethod
    def _agent_response_for_runtime(
        db: Session,
        *,
        trigger_message_id: str | None,
        agent_id: str,
        runtime_device_id: str,
        runtime_task_id: str,
    ) -> ProjectChatMessage | None:
        trigger_filter = (
            or_(
                ProjectChatMessage.trigger_message_id.is_(None),
                ProjectChatMessage.trigger_message_id == "",
            )
            if not trigger_message_id
            else ProjectChatMessage.trigger_message_id == trigger_message_id
        )
        return (
            db.query(ProjectChatMessage)
            .filter(
                trigger_filter,
                ProjectChatMessage.agent_id == agent_id,
                ProjectChatMessage.runtime_device_id == runtime_device_id,
                ProjectChatMessage.runtime_task_id == runtime_task_id,
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .first()
        )

    def _set_task_ai_state(
        self,
        db: Session,
        *,
        row: ProjectChatMessage,
        trigger: ProjectChatMessage | None,
        agent: ProjectChatAgent | None,
        status_value: str,
        prompt: str | None = None,
        user_id: int | None = None,
        error: object | None = None,
    ) -> None:
        """Store task AI current state on loop_item, the only current source."""

        metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
        run_id = metadata.get("run_id")
        if not isinstance(run_id, str) or not run_id:
            run_id = str(uuid.uuid7()) if hasattr(uuid, "uuid7") else str(uuid.uuid4())

        row.metadata_json = {**metadata, "run_id": run_id, "run_status": status_value}
        if metadata.get("conversation_only") is True:
            return
        if not row.task_id:
            return

        with db.no_autoflush:
            task = (
                db.query(LoopItem)
                .filter(LoopItem.id == row.task_id)
                .populate_existing()
                .with_for_update()
                .one_or_none()
            )
        if task is None or not loop_datetime_value_is_unset(task.deleted_at):
            logger.warning(
                "[ProjectChat] Task AI state update skipped because task was not found: "
                "project_id=%s task_id=%s message_id=%s run_id=%s status=%s",
                row.project_id,
                row.task_id,
                row.message_id,
                run_id,
                status_value,
            )
            return

        now = datetime.now(UTC).replace(tzinfo=None)
        previous_board_status = task.status
        task_metadata = dict(task.metadata_json or {})
        external_index = (
            task_metadata.get("external_index") is True
            or task_metadata.get("external_shadow") is True
        )
        previous_state = task_metadata.get(TASK_AI_STATE_KEY)
        previous_state = previous_state if isinstance(previous_state, dict) else {}
        previous_run_id = previous_state.get("run_id")
        previous_status = previous_state.get("status")
        if (
            status_value in PROJECT_CHAT_TERMINAL_RUN_STATUSES
            and isinstance(previous_run_id, str)
            and previous_run_id
            and previous_run_id != run_id
            and previous_status not in PROJECT_CHAT_TERMINAL_RUN_STATUSES
        ):
            logger.info(
                "[ProjectChat] Ignored stale terminal task AI state: "
                "project_id=%s task_id=%s message_id=%s run_id=%s current_run_id=%s",
                row.project_id,
                row.task_id,
                row.message_id,
                run_id,
                previous_run_id,
            )
            return
        next_state = {
            **previous_state,
            "run_id": run_id,
            "status": status_value,
            "agent_id": row.agent_id,
            "agent_name": (
                row.sender_name if agent is None else str(agent.title or agent.name)
            ),
            "trigger_message_id": (
                trigger.message_id if trigger else (row.trigger_message_id or None)
            ),
            "project_chat_message_id": row.message_id,
            "runtime_device_id": row.runtime_device_id or None,
            "runtime_task_id": row.runtime_task_id or None,
            "updated_at": now.isoformat(),
        }
        if prompt:
            next_state["prompt"] = prompt[:100_000]
        if user_id is not None:
            next_state["updated_by_user_id"] = user_id
        next_state["auto_retry"] = metadata.get("auto_retry") is True
        if status_value == "running":
            lease_expires_at = now + timedelta(seconds=TASK_AI_RUNNING_LEASE_SECONDS)
            next_state["started_at"] = now.isoformat()
            next_state["heartbeat_at"] = now.isoformat()
            next_state["lease_expires_at"] = lease_expires_at.isoformat()
            next_state["completed_at"] = None
            next_state["last_error"] = None
            if (
                not external_index
                and task_metadata.get("dispatch_child") is not True
                and task.status
                not in {
                    "in_progress",
                    "completed",
                }
            ):
                project = db.get(CloudProject, task.cloud_project_id)
                if project is not None:
                    next_status = automatic_project_status(
                        project,
                        current_status=task.status,
                        candidate_status="in_progress",
                    )
                    if next_status != task.status:
                        write_status_change(
                            task_metadata,
                            project=project,
                            from_status=task.status,
                            to_status=next_status,
                            trigger="ai_started",
                            by_user_id=None,
                        )
                        task.status = next_status
                        task.completed_at = ProjectChatService._loop_unset_datetime(db)
                        task.sort_order = 0
        else:
            next_state["completed_at"] = now.isoformat()
            next_state["heartbeat_at"] = None
            next_state["lease_expires_at"] = None
            if isinstance(error, str) and error:
                next_state["last_error"] = error
            if status_value == "failed" and next_state.get("auto_retry") is True:
                next_state["auto_retry_count"] = (
                    int(previous_state.get("auto_retry_count") or 0) + 1
                )

        execution_state = _EXECUTION_STATE_FROM_AI_STATUS.get(status_value)
        if execution_state is not None:
            task_metadata[EXECUTION_STATE_KEY] = execution_state
            task_metadata[EXECUTION_UPDATED_AT_KEY] = now.isoformat()
        task_metadata[TASK_AI_STATE_KEY] = next_state
        if previous_state.get("status") != status_value:
            task_metadata = advance_content_revision(task_metadata)
            self._queue_loop_item_change(db, task)
        task.metadata_json = task_metadata
        task.version += 1
        self._queue_task_status_change(db, task, previous_board_status, row)
        if (
            status_value != "running"
            or previous_status != "running"
            or previous_run_id != run_id
            or not metadata.get("activity_at")
        ):
            self._record_activity_timestamp(row)
        logger.debug(
            "[ProjectChat] Task AI state set: "
            "project_id=%s task_id=%s task_status=%s ai_status=%s "
            "message_id=%s run_id=%s runtime_device_id=%s runtime_task_id=%s "
            "lease_expires_at=%s",
            row.project_id,
            row.task_id,
            task.status,
            status_value,
            row.message_id,
            run_id,
            row.runtime_device_id,
            row.runtime_task_id,
            next_state.get("lease_expires_at"),
        )

    def _reconcile_ai_run_projection(
        self, db: Session, *, row: ProjectChatMessage
    ) -> bool:
        """Keep message projection aligned with loop_item AI current state."""

        if row.sender_type != "agent":
            return False
        metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
        if metadata.get("activity_type") == "manager_assignment":
            return False
        if row.status in {"completed", "failed"}:
            if metadata.get("run_status") == row.status:
                return False
            row.metadata_json = {**metadata, "run_status": row.status}
            if row.task_id:
                self._set_task_ai_state(
                    db,
                    row=row,
                    trigger=None,
                    agent=None,
                    status_value=row.status,
                )
            logger.warning(
                "[ProjectChat] Reconciled stale AI message metadata from message status: "
                "project_id=%s task_id=%s message_id=%s message_status=%s",
                row.project_id,
                row.task_id,
                row.message_id,
                row.status,
            )
            return True
        if row.status != "streaming" or not row.task_id:
            return False

        task = db.get(LoopItem, row.task_id)
        task_metadata = (
            task.metadata_json
            if task is not None and isinstance(task.metadata_json, dict)
            else {}
        )
        ai_state = task_metadata.get(TASK_AI_STATE_KEY)
        ai_state = ai_state if isinstance(ai_state, dict) else {}
        run_status = ai_state.get("status")
        if run_status not in PROJECT_CHAT_TERMINAL_RUN_STATUSES:
            return False
        if ai_state.get("project_chat_message_id") != row.message_id:
            return False

        status_value = (
            "failed"
            if run_status in {"failed", "cancelled", "canceled"}
            else "completed"
        )
        row.status = status_value
        row.message_type = "text"
        row.metadata_json = {**metadata, "run_status": status_value}
        if row.status == "completed":
            self._advance_task_to_review(db, row)
        self._record_activity_timestamp(row)
        logger.warning(
            "[ProjectChat] Reconciled streaming AI message from loop_item AI state: "
            "project_id=%s task_id=%s message_id=%s run_status=%s",
            row.project_id,
            row.task_id,
            row.message_id,
            run_status,
        )
        return True

    @staticmethod
    def _loop_unset_datetime(db: Session) -> object:
        return loop_unset_datetime_for_connection(
            db.connection(),
            "completed_at",
        )

    @staticmethod
    def _advance_task_to_review(db: Session, row: ProjectChatMessage) -> None:
        """Move an Issue assigned to this project agent into human review."""

        if not row.task_id:
            return
        message_metadata = (
            row.metadata_json if isinstance(row.metadata_json, dict) else {}
        )
        if message_metadata.get("dispatch_role") in {"manager", "member"}:
            return
        task = db.get(LoopItem, row.task_id)
        if (
            task is None
            or task.status in {"completed", "in_review"}
            or not loop_datetime_value_is_unset(task.deleted_at)
        ):
            return
        if not row.agent_id or task.assignee_agent_id != row.agent_id:
            return
        task_metadata = (
            dict(task.metadata_json) if isinstance(task.metadata_json, dict) else {}
        )
        current_ai_state = task_metadata.get(TASK_AI_STATE_KEY)
        current_ai_state = (
            current_ai_state if isinstance(current_ai_state, dict) else {}
        )
        current_message_id = current_ai_state.get("project_chat_message_id")
        if (
            isinstance(current_message_id, str)
            and current_message_id
            and current_message_id != row.message_id
            and current_ai_state.get("status") not in PROJECT_CHAT_TERMINAL_RUN_STATUSES
        ):
            return
        if (
            task_metadata.get("external_index") is True
            or task_metadata.get("external_shadow") is True
            or task_metadata.get("dispatch_child") is True
            or isinstance(task_metadata.get("workflow_plan"), dict)
        ):
            return
        previous_status = task.status
        project = db.get(CloudProject, task.cloud_project_id)
        if project is None:
            return
        next_status = automatic_project_status(
            project, current_status=task.status, candidate_status="in_review"
        )
        if next_status == task.status:
            return
        write_status_change(
            task_metadata,
            project=project,
            from_status=task.status,
            to_status=next_status,
            trigger="ai_completed",
            by_user_id=None,
        )
        task.metadata_json = task_metadata
        task.status = next_status
        task.completed_at = ProjectChatService._loop_unset_datetime(db)
        task.sort_order = 0
        task.version += 1
        ProjectChatService._queue_task_status_change(db, task, previous_status, row)

    def fail_agent_response(
        self,
        db: Session,
        *,
        user_id: int,
        request: ProjectChatAgentFailure,
    ) -> ProjectChatMessageView:
        project = self._require_scope(
            db,
            user_id=user_id,
            project_id=request.project_id,
            task_id=request.task_id,
            required_role=BaseRole.Developer,
        )
        self._require_task_execution(db, user_id, project, request.task_id)
        row = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.message_id == request.message_id,
                ProjectChatMessage.project_id == request.project_id,
                _task_id_filter(ProjectChatMessage.task_id, request.task_id),
                ProjectChatMessage.sender_type == "agent",
                ProjectChatMessage.status.in_(("pending", "streaming")),
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .first()
        )
        if row is None:
            raise HTTPException(
                status.HTTP_404_NOT_FOUND, "Active AI response not found"
            )
        trigger = (
            db.query(ProjectChatMessage)
            .filter(
                ProjectChatMessage.message_id == row.trigger_message_id,
                ProjectChatMessage.sender_type == "user",
                ProjectChatMessage.sender_id == str(user_id),
                loop_datetime_is_unset(ProjectChatMessage.deleted_at),
            )
            .first()
        )
        started_by_user = (
            not row.trigger_message_id
            and (row.metadata_json or {}).get("started_by_user_id") == user_id
        )
        if trigger is None and not started_by_user:
            raise HTTPException(
                status.HTTP_403_FORBIDDEN, "Only the sender can fail this AI response"
            )
        row.message_type = "text"
        self._finish_activity(
            db,
            row,
            status_value="failed",
            content=request.error,
            error=request.error,
        )
        self._commit(db)
        db.refresh(row)
        return self.to_view(row, db=db)

    @staticmethod
    def _require_task_execution(
        db: Session, user_id: int, project: LoopItem, task_id: str | None
    ) -> None:
        if task_id is None or project.task_provider in {"github", "gitlab"}:
            return
        from app.services.cloud_projects.access import IssueAction
        from app.services.loop_items.service import loop_item_service

        task = loop_item_service._get_item_row(db, task_id, for_update=True)
        if str(task.cloud_project_id) != str(project.id):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Project task not found")
        loop_item_service._require_item_access(
            db, task, user_id, action=IssueAction.EXECUTE
        )

    def _require_scope(
        self,
        db: Session,
        *,
        user_id: int,
        project_id: str,
        task_id: str | None,
        required_role: BaseRole,
    ) -> LoopItem:
        from app.services.loop_items.service import loop_item_service

        def require_task_access(
            task: LoopItem, project_access: CloudProjectAccess | None
        ) -> CloudProjectAccess:
            # Writes recheck membership after acquiring the Issue row lock.
            access = (
                item_access_from_project(db, task, user_id, project_access)
                if required_role == BaseRole.Viewer
                else None
            )
            return loop_item_service._require_item_access(
                db, task, user_id, access=access
            )

        task = None
        try:
            access = require_cloud_project_role(
                db, project_id, user_id, BaseRole.Viewer
            )
        except HTTPException as cause:
            if cause.status_code != status.HTTP_404_NOT_FOUND or task_id is None:
                raise
            task = loop_item_service._get_item_row(
                db, task_id, for_update=required_role != BaseRole.Viewer
            )
            if str(task.cloud_project_id) != str(project_id):
                raise HTTPException(status.HTTP_404_NOT_FOUND, "Project task not found")
            access = require_task_access(task, None)
        project = access.project
        if task_id is None:
            if not has_permission(access.role, required_role):
                raise HTTPException(
                    status.HTTP_403_FORBIDDEN, "Insufficient permission"
                )
            return project
        if project.task_provider in {"github", "gitlab"}:
            from app.services.loop_items.external_provider import (
                external_loop_item_provider,
            )

            external_task = external_loop_item_provider.get(db, task_id, user_id)
            if external_task["cloud_project_id"] != str(project.id):
                raise HTTPException(status.HTTP_404_NOT_FOUND, "Project task not found")
            if not has_permission(access.role, required_role):
                raise HTTPException(
                    status.HTTP_403_FORBIDDEN, "Insufficient permission"
                )
            return project
        if task is None:
            query = db.query(LoopItem).filter(
                LoopItem.id == task_id,
                LoopItem.cloud_project_id == project_id,
                LoopItem.resource_type == "task",
                loop_datetime_is_unset(LoopItem.deleted_at),
            )
            if required_role != BaseRole.Viewer:
                query = query.with_for_update()
            task = query.first()
            if task is None:
                raise HTTPException(status.HTTP_404_NOT_FOUND, "Project task not found")
            access = require_task_access(task, access)
        if not has_permission(access.role, required_role):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Insufficient permission")
        return project

    def _validate_comment_mentions(
        self,
        db: Session,
        project: LoopItem,
        user_id: int,
        task_id: str | None,
        mentions: list[ProjectChatMention],
    ) -> None:
        agent_mentions = [mention for mention in mentions if mention.type == "agent"]
        if not agent_mentions:
            return
        unknown = [
            mention.id
            for mention in agent_mentions
            if self._agent_row_or_none(
                db, project_id=project.id, agent_id=mention.id, active_only=True
            )
            is None
        ]
        if unknown:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Mentioned AI is not a member of this project chat",
            )
        if task_id:
            self._require_task_execution(db, user_id, project, task_id)

    @staticmethod
    def _agent_row_or_none(
        db: Session, *, project_id: str, agent_id: str, active_only: bool
    ) -> ProjectChatAgent | None:
        query = db.query(ProjectChatAgent).filter(
            ProjectChatAgent.id == agent_id,
            ProjectChatAgent.cloud_project_id == project_id,
            loop_datetime_is_unset(ProjectChatAgent.deleted_at),
        )
        if active_only:
            query = query.filter(ProjectChatAgent.status == "active")
        return query.first()

    def _agent_row(
        self, db: Session, *, project_id: str, agent_id: str, active_only: bool = False
    ) -> ProjectChatAgent:
        row = self._agent_row_or_none(
            db, project_id=project_id, agent_id=agent_id, active_only=active_only
        )
        if row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Project chat AI not found")
        if active_only:
            from app.services.collaboration_permissions import (
                collaboration_permission_service,
            )

            collaboration_permission_service.require_project_agent(
                db, project_id, row.id
            )
        return row

    @staticmethod
    def _authorize_team_binding(db, project, user_id, team_id, share_with_workspace):
        from app.services.collaboration_permissions import (
            collaboration_permission_service,
        )
        from app.services.workspaces.service import workspace_service

        if share_with_workspace:
            workspace_service.ensure_accessible_agent_authorized(
                db, workspace_id=project.workspace_id, user_id=user_id, team_id=team_id
            )
        collaboration_permission_service.require_project_team(
            db, project.id, team_id, require_binding=False
        )

    @staticmethod
    def _validate_execution_device(
        db: Session,
        *,
        user_id: int,
        environment: str,
        execution_device_id: str | None,
    ) -> None:
        """Delegate to the single Wework execution-target validator."""

        from app.services.loop_item_executions.profile import (
            validate_wework_execution_target,
        )

        validate_wework_execution_target(
            db,
            user_id=user_id,
            environment=environment,
            execution_device_id=execution_device_id,
        )

    @staticmethod
    def _changes_executable_agent_configuration(
        request: ProjectChatAgentUpdate,
    ) -> bool:
        executable_fields = {
            "runtime",
            "visibility",
            "wegent_team_id",
            "model",
            "model_type",
            "model_options",
            "execution_policy",
            "model_policy",
            "system_prompt",
            "capability_mode",
            "execution_environment",
            "execution_mode",
            "execution_device_id",
            "workspace_binding",
            "local_project_id",
            "max_concurrent_executions",
            "workspace_policy",
            "default_runtime_profile_id",
            "plugins",
            "additional_skills",
            "mcp_servers",
        }
        return bool(request.model_fields_set & executable_fields)

    @staticmethod
    def _visible_mcp_servers(
        config: dict[str, Any], *, expose_configuration: bool
    ) -> dict[str, Any]:
        servers = config.get("mcp_servers")
        if not isinstance(servers, dict):
            return {}
        if expose_configuration:
            return dict(servers)
        return {str(name): {} for name in servers}

    @staticmethod
    def agent_to_view(
        row: ProjectChatAgent,
        db: Session | None = None,
        *,
        viewer_user_id: int | None = None,
        project_access: CloudProjectAccess | None = None,
    ) -> ProjectChatAgentView:
        config = bot_config(row)
        can_edit = (
            db is not None
            and viewer_user_id is not None
            and can_edit_project_definition(db, row, viewer_user_id, project_access)
        )
        if db is not None and config.get("wegent_team_id") is not None:
            from app.services.team_access_policy import can_edit_team

            team = db.get(Kind, int(config["wegent_team_id"]))
            can_edit = bool(
                team is not None
                and viewer_user_id is not None
                and can_edit_team(db, team, viewer_user_id)
            )
        created_by_user_name = None
        if db is not None and row.created_by_user_id:
            from app.models.user import User

            creator = db.get(User, row.created_by_user_id)
            created_by_user_name = creator.user_name if creator else None
        workspace_binding = (
            read_agent_workspace_binding(db, agent=row)
            if db is not None
            else ProjectChatWorkspaceBindingView(
                type=(
                    "legacy_project"
                    if int(row.local_project_id or 0) > 0
                    else "standalone"
                ),
                status=(
                    "needs_rebind" if int(row.local_project_id or 0) > 0 else "ready"
                ),
                projectId=row.local_project_id or None,
                deviceId=row.device_id or None,
            )
        )
        can_use = False
        unavailable_reason = config.get("permission_migration_reason")
        if db is not None and viewer_user_id is not None:
            from app.services.collaboration_permissions import (
                collaboration_permission_service,
            )

            if project_access is not None:
                if project_access.project.id != row.cloud_project_id:
                    raise ValueError("Agent must belong to the authorized project")
                can_use = has_permission(project_access.role, ACTION_ROLES["execute"])
            else:
                can_use = collaboration_permission_service.check(
                    db, viewer_user_id, "execute", row.cloud_project_id
                ).allowed
            if row.status == "active":
                try:
                    collaboration_permission_service.require_project_agent(
                        db, row.cloud_project_id, row.id
                    )
                except HTTPException:
                    can_use = False
                    unavailable_reason = "resource_authorization_revoked"
        can_use = can_use and row.status == "active"
        return ProjectChatAgentView(
            id=row.id,
            project_id=row.cloud_project_id,
            name=row.title or row.name or "AI",
            runtime=str(config["runtime"]),
            wegent_team_id=(
                int(config["wegent_team_id"])
                if config.get("wegent_team_id") is not None
                else None
            ),
            model=config.get("model") if isinstance(config.get("model"), str) else None,
            model_type=(
                config.get("model_type")
                if config.get("model_type") in {"public", "user", "group", "runtime"}
                else None
            ),
            model_options=(
                dict(config["model_options"])
                if isinstance(config.get("model_options"), dict)
                else {}
            ),
            system_prompt=(
                config.get("system_prompt")
                if isinstance(config.get("system_prompt"), str)
                else ""
            ),
            capability_description=row.description or "",
            capability_mode=(
                config.get("capability_mode") or BOT_DEFAULT_CAPABILITY_MODE
            ),
            status="archived" if row.status == "archived" else "active",
            visibility=config.get("visibility") or BOT_DEFAULT_VISIBILITY,
            execution_environment=(
                config.get("execution_environment") or BOT_DEFAULT_EXECUTION_ENVIRONMENT
            ),
            execution_mode=config.get("execution_mode") or BOT_DEFAULT_EXECUTION_MODE,
            execution_device_id=row.device_id or None,
            execution_policy=config.get("execution_policy"),
            model_policy=config.get("model_policy"),
            workspace_binding=workspace_binding,
            local_project_id=workspace_binding.project_id,
            max_concurrent_executions=int(
                config.get("max_concurrent_executions")
                or BOT_DEFAULT_MAX_CONCURRENT_EXECUTIONS
            ),
            workspace_policy=str(
                config.get("workspace_policy") or BOT_DEFAULT_WORKSPACE_POLICY
            ),
            default_runtime_profile_id=(
                str(config["default_runtime_profile_id"])
                if config.get("default_runtime_profile_id")
                else None
            ),
            plugins=(
                config["plugins"] if isinstance(config.get("plugins"), list) else []
            ),
            additional_skills=(
                config["additional_skills"]
                if isinstance(config.get("additional_skills"), list)
                else []
            ),
            mcp_servers=ProjectChatService._visible_mcp_servers(
                config,
                expose_configuration=(
                    viewer_user_id is None or viewer_user_id == row.created_by_user_id
                ),
            ),
            created_by_user_id=row.created_by_user_id,
            created_by_user_name=created_by_user_name,
            can_edit=can_edit,
            can_use=can_use,
            unavailable_reason=unavailable_reason,
            version=row.version,
            created_at=row.created_at.isoformat(),
            updated_at=row.updated_at.isoformat(),
        )

    @staticmethod
    def to_view(row: ProjectChatMessage, *, db: Session) -> ProjectChatMessageView:
        import hashlib

        from app.services.project_chat.message_provenance import message_provenance

        metadata = row.metadata_json if isinstance(row.metadata_json, dict) else {}
        publication = metadata.get("assistant_publication")
        stand_in = metadata.get("stand_in")
        if (
            row.sender_type == "agent"
            and isinstance(stand_in, dict)
            and stand_in.get("binding_id")
            and type(stand_in.get("user_id")) is int
            and stand_in["user_id"] > 0
        ):
            publication = {**stand_in, "verified": True}
        runtime_device_id, runtime_task_id = row.runtime_device_id, row.runtime_task_id
        if not (runtime_device_id and runtime_task_id):
            runtime_device_id, runtime_task_id = None, None
            if isinstance(publication, dict) and (
                publication.get("verified") is True
                or publication.get("source_verified") is True
            ):
                device_id, task_id = publication.get("device_id"), publication.get(
                    "task_id"
                )
                if isinstance(device_id, str) and isinstance(task_id, str):
                    runtime_device_id, runtime_task_id = device_id, task_id
        runtime_address = None
        provenance = message_provenance(db, row)
        if runtime_device_id and runtime_task_id:
            runtime_address = {
                "deviceId": runtime_device_id,
                "taskId": runtime_task_id,
            }
        trace_ref = None
        trace_state = "history-unavailable"
        if runtime_device_id and runtime_task_id:
            identity = "\0".join(
                (
                    row.project_id,
                    row.task_id or "",
                    runtime_device_id,
                    runtime_task_id,
                )
            )
            trace_ref = hashlib.sha256(identity.encode()).hexdigest()
            trace_state = "available"
        return ProjectChatMessageView(
            **provenance,
            trace_ref=trace_ref,
            trace_state=trace_state,
            sequence_number=row.id,
            message_id=row.message_id,
            client_message_id=row.client_message_id or None,
            project_id=row.project_id,
            task_id=row.task_id or None,
            sender={
                "type": row.sender_type,
                "id": row.sender_id,
                "name": row.sender_name,
            },
            type=row.message_type,
            content=row.content,
            metadata={
                key: value
                for key, value in metadata.items()
                if key not in {"submission_result", "request_digest"}
            },
            trigger_message_id=row.trigger_message_id or None,
            reply_to_message_id=row.reply_to_message_id or None,
            root_message_id=row.thread_root_message_id or None,
            agent_id=row.agent_id or None,
            runtime_address=runtime_address,
            status=row.status,
            created_at=database_datetime_as_utc(db, row.created_at).isoformat(),
            updated_at=database_datetime_as_utc(db, row.updated_at).isoformat(),
        )

    @classmethod
    def to_shared_view(
        cls, row: ProjectChatMessage, *, db: Session, viewer_user_id: int
    ) -> ProjectChatMessageView:
        """Render one member-specific shared view over the internal projection."""

        from app.services.project_chat.message_provenance import (
            is_private_execution_message,
            message_runtime_is_shared,
            message_runtime_owner_id,
            shared_message_metadata,
        )

        view = cls.to_view(row, db=db)
        if message_runtime_owner_id(db, row) == viewer_user_id:
            return view
        runtime_shared = message_runtime_is_shared(db, row)
        private_execution = is_private_execution_message(
            row.message_type, row.metadata_json
        )
        return view.model_copy(
            update={
                "content": ("" if private_execution else view.content),
                "type": (
                    "agent_chunk"
                    if private_execution and view.type == "text"
                    else view.type
                ),
                "metadata": shared_message_metadata(
                    view.metadata, include_runtime=runtime_shared
                ),
                "runtime_address": view.runtime_address if runtime_shared else None,
                "trace_state": (
                    "restricted"
                    if view.trace_ref is not None
                    else "history-unavailable"
                ),
            }
        )


project_chat_service = ProjectChatService()
