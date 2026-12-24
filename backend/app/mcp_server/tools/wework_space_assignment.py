# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Select a runner for ordinary assignments made by a device manager."""
from dataclasses import dataclass, field

from sqlalchemy.orm import Session

from app.mcp_server.auth import MCPAuthInfo
from app.models.delivery import LoopItem, ProjectChatAgent
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.schemas.runner_routing import RunnerSelection
from app.services.collaboration_group_execution import (
    collaboration_group_agent_matches,
    collaboration_group_snapshot_for_dispatch,
    manager_runner_selection,
)
from app.services.collaboration_revocation import execution_authorized
from app.services.issue_coordination import (
    authorize_manager_turn,
    coordination_activity,
    manager_round_turn,
)
from app.services.loop_item_executions.runtime_identity import execution_runtime_turn_id
from app.services.loop_item_executions.service import loop_item_execution_service
from app.services.project_chat.service import compiled_bot_config
from app.services.runner_routing import group_member_selection


@dataclass
class ManagerHandoff:
    """Release the initial dispatch after enqueue, publish only after commit."""

    dispatch: LoopItemExecution
    root: ProjectChatMessage | None
    completed: LoopItemExecution | None = field(default=None, init=False)

    def __call__(self, db: Session) -> None:
        dispatch, root = self.dispatch, self.root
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
        self.completed = completed


def prepare_manager_handoff(
    db: Session, auth: MCPAuthInfo, project_id: int, item_id: str, agent_id: str
) -> tuple[RunnerSelection | None, ManagerHandoff | None]:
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
    intent = dispatch.execution_intent
    context = intent.get("origin_context") or {}
    if context.get("dispatch_protocol_version") != 2:
        return None, None
    group = collaboration_group_snapshot_for_dispatch(item=item, execution=dispatch)
    root = _require_active_manager(db, auth, item, dispatch, execution)
    # Ordinary assignments share the project_robot scope, even for agents
    # outside the group. Only group members may inherit the runner.
    handoff = (
        None
        if parent_id or dispatch.execution_environment == "wegent"
        else ManagerHandoff(dispatch, root)
    )
    agent = db.get(ProjectChatAgent, agent_id)
    if (
        not agent
        or str(agent.cloud_project_id) != str(project_id)
        or not any(
            collaboration_group_agent_matches(ref, agent)
            for ref in group.get("members", [])
        )
    ):
        return None, handoff
    config = compiled_bot_config(db, agent, execution_user_id=auth.user_id)
    selection = manager_runner_selection(intent, agent.id, str(config["runtime"]))
    runner = (
        RunnerSelection.model_validate(group_member_selection(config, selection))
        if selection and config.get("execution_policy")
        else None
    )
    return runner, handoff


def _require_active_manager(
    db: Session,
    auth: MCPAuthInfo,
    item: LoopItem,
    dispatch: LoopItemExecution,
    execution: LoopItemExecution,
) -> ProjectChatMessage | None:
    if not execution_authorized(db, dispatch):
        raise ValueError("Manager dispatch authority revoked")
    root = coordination_activity(
        db, item, dispatch.runtime_origin_context["dispatch_id"], for_update=True
    )
    if execution.id == dispatch.id:
        if (
            dispatch.executor_owner_user_id != auth.user_id
            or dispatch.status not in {"claimed", "running"}
            or (
                root
                and (
                    root.status != "active"
                    or root.metadata_json.get("manager_reply_execution_id")
                )
            )
        ):
            raise ValueError("Manager execution is no longer current")
        return root

    if not root or auth.task_id != 0 or dispatch.execution_environment == "wegent":
        raise ValueError("Manager reply is unavailable")
    # The signed task binds a reply execution and optionally a specific batch.
    # Admit the first write through the same comment-order checks as batch creation.
    turn = execution_runtime_turn_id(execution)
    if auth.subtask_id:
        batch = db.get(ProjectChatMessage, auth.subtask_id)
        if not batch or root.status != "active":
            raise ValueError("Manager round is no longer current")
        turn = manager_round_turn(batch)
    authorize_manager_turn(
        db,
        root,
        item,
        dispatch,
        user_id=auth.user_id,
        task_id=auth.task_id,
        subtask_id=auth.subtask_id,
        device_execution_id=execution.id,
        runtime_task=execution.runtime_task_id,
        turn=turn,
    )
    if root.status != "active":
        raise ValueError("Manager dispatch has finished")
    return root
