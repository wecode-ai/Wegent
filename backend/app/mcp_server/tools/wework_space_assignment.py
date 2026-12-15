# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Select a runner for ordinary assignments made by a device manager."""
from sqlalchemy.orm import Session

from app.mcp_server.auth import MCPAuthInfo
from app.models.delivery import LoopItem, ProjectChatAgent
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.schemas.runner_routing import RunnerSelection
from app.services.collaboration_group_execution import (
    collaboration_group_agent_matches,
    collaboration_group_snapshot_for_dispatch,
)
from app.services.collaboration_revocation import execution_authorized
from app.services.issue_coordination import (
    coordination_activity,
    require_manager_reply,
)
from app.services.loop_item_executions.service import loop_item_execution_service
from app.services.project_chat.service import compiled_bot_config
from app.services.runner_routing import group_member_selection


def prepare_manager_handoff(
    db: Session, auth: MCPAuthInfo, project_id: int, item_id: str, agent_id: str
) -> tuple[RunnerSelection | None, LoopItemExecution | None]:
    """Retain choices for the signed manager's own group on an ordinary handoff."""
    if auth.auth_type != "task" or not auth.device_manager_execution_id:
        return None, None
    execution = db.get(LoopItemExecution, auth.device_manager_execution_id)
    if (
        not execution
        or execution.cloud_project_id != str(project_id)
        or execution.loop_item_id != item_id
    ):
        return None, None
    origin = execution.runtime_origin_context
    parent_id = origin.get("collaboration_dispatch_execution_id")
    # The first read only identifies the dispatch. Re-read its current grant
    # after acquiring the same Issue lock used by batch admission.
    item = db.get(LoopItem, item_id, populate_existing=True, with_for_update=True)
    if item is None:
        raise ValueError("Issue no longer exists")
    dispatch = db.get(
        LoopItemExecution,
        parent_id or execution.id,
        populate_existing=True,
        with_for_update=True,
    )
    if (
        not dispatch
        or dispatch.cloud_project_id != str(project_id)
        or dispatch.loop_item_id != item_id
    ):
        raise ValueError("Manager dispatch is unavailable")
    context = dispatch.runtime_origin_context
    selection = context.get("runner_selection")
    if context.get("dispatch_protocol_version") != 2:
        return None, None
    group = collaboration_group_snapshot_for_dispatch(item=item, execution=dispatch)
    agent = db.get(ProjectChatAgent, agent_id)
    if (
        not agent
        or str(agent.cloud_project_id) != str(project_id)
        or not any(
            collaboration_group_agent_matches(ref, agent)
            for ref in group.get("members", [])
        )
    ):
        return None, None
    root = _require_active_manager(db, auth, item, dispatch, execution)
    config = compiled_bot_config(db, agent, execution_user_id=auth.user_id)
    runner = (
        RunnerSelection.model_validate(group_member_selection(config, selection))
        if selection and config.get("execution_policy")
        else None
    )
    # Ordinary assignments share the Issue's project_robot scope. Release it
    # in the same transaction that enqueues the successor. Comment continuations
    # have their own scope and are finalized by their runtime.
    if parent_id or dispatch.execution_environment == "wegent":
        return runner, None
    completed = loop_item_execution_service.complete(
        db,
        execution_id=dispatch.id,
        expected_status=dispatch.status,
        expected_version=dispatch.version,
        commit=False,
        termination_reason="manager_assignment",
    )
    if not completed or completed.status != "completed":
        raise ValueError("Manager dispatch changed during assignment")
    if root:
        root.status = "completed"
    return runner, completed


def _require_active_manager(
    db: Session,
    auth: MCPAuthInfo,
    item: LoopItem,
    dispatch: LoopItemExecution,
    execution: LoopItemExecution,
) -> ProjectChatMessage | None:
    if not execution_authorized(db, dispatch):
        raise ValueError("Manager dispatch authority revoked")
    reply = (
        require_manager_reply(db, dispatch, execution.id)
        if execution.id != dispatch.id
        else None
    )
    root = coordination_activity(
        db, item, dispatch.runtime_origin_context["dispatch_id"], for_update=True
    )
    if root and root.status != "active":
        raise ValueError("Manager dispatch has finished")
    active_reply = (
        root.metadata_json.get("manager_reply_execution_id") if root else None
    )
    if reply is None:
        if (
            dispatch.executor_owner_user_id != auth.user_id
            or dispatch.status not in {"claimed", "running"}
            or active_reply
        ):
            raise ValueError("Manager execution is no longer current")
        return root
    if not root or active_reply != reply.id or auth.user_id != reply.assigner_user_id:
        raise ValueError("Manager reply is no longer current")
    if not auth.subtask_id:
        if reply.status not in {"claimed", "running"}:
            raise ValueError("Manager reply is no longer active")
        return root
    batch = db.get(
        ProjectChatMessage,
        auth.subtask_id,
        populate_existing=True,
        with_for_update=True,
    )
    if (
        not batch
        or root.metadata_json.get("last_batch") != batch.message_id
        or batch.metadata_json.get("manager_reply_execution_id") != reply.id
        or reply.status not in {"claimed", "running", "completed"}
    ):
        raise ValueError("Manager round is no longer current")
    return root
