"""Resolve explicit project identities without widening delegated authority."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.mcp_server.auth import MCPAuthInfo
from app.models.delivery import CloudProject, LoopItem, loop_datetime_value_is_unset
from app.models.loop_item_execution import LoopItemExecution
from app.services.issue_coordination import current_dispatch_id
from app.stores.tasks.automation import live_managed_assistant

from .protocol import digest, failure

_PARENT_READS = {
    "get_board_item",
    "list_board_item_comments",
    "list_deliveries",
    "read_delivery",
    "download_delivery_asset",
}
_EXECUTOR_ACTIONS = _PARENT_READS | {
    "add_board_item_comment",
    "list_item_attachments",
    "upload_item_attachment",
    "read_item_attachment",
    "delete_item_attachment",
    "create_delivery",
    "upload_delivery_asset",
    "finalize_delivery",
    "discard_delivery_draft",
    "list_space_files",
    "read_space_file",
}


def is_executor(context: dict[str, str]) -> bool:
    # Keep persisted dispatch roles aligned with Executor's space_context_role.
    return context.get("dispatch_role", "").strip() in {"executor", "member", "worker"}


def _revoked() -> HTTPException:
    return failure("scope_violation", "Issue dispatch is no longer current", 403)


def _require_pipeline_binding(
    token: MCPAuthInfo,
    execution: LoopItemExecution,
    intent: dict[str, Any],
    labels: dict[str, Any],
    task: dict[str, Any],
) -> int:
    """Only a persisted managed Team handoff can move past the source assistant."""
    managed = intent.get("managed_task")
    origin = intent["origin_context"]
    status = task.get("status")
    if (
        execution.execution_environment != "wegent"
        or execution.runtime_task_id != str(token.task_id)
        or execution.team_id <= 0
        or labels.get("projectAutomationTeamId") != str(execution.team_id)
        or not token.project_group_execution
        or labels.get("projectGroupExecution") is not True
        or origin.get("dispatch_protocol_version") != 2
        or not isinstance(managed, dict)
        or managed.get("task_id") != token.task_id
        or not isinstance(status, dict)
        or status.get("status") not in ("PENDING", "RUNNING")
    ):
        raise _revoked()
    if origin["dispatch_role"] == "manager":
        if labels.get("projectAutomationManagerSubtaskId") != str(token.subtask_id):
            raise _revoked()
    elif (
        origin["dispatch_role"] != "member"
        or labels.get("dispatchRole") != "executor"
        or "projectAutomationManagerSubtaskId" in labels
    ):
        raise _revoked()
    # Executor acceptance retires the marker. While present it must own this turn.
    if "pipelinePendingHandoff" in labels:
        marker = labels["pipelinePendingHandoff"]
        parts = marker.split(":", 2) if isinstance(marker, str) else []
        if (
            len(parts) != 3
            or not all(part.isdecimal() and not part.startswith("0") for part in parts)
            or parts[2] != str(token.subtask_id)
            or (
                task["spec"]["currentStage"] == 1
                and parts[0] != str(managed["assistant_subtask_id"])
            )
        ):
            raise _revoked()
    return managed["assistant_subtask_id"]


def _require_live_turn(
    db: Session,
    token: MCPAuthInfo,
    execution: LoopItemExecution,
    intent: dict[str, Any],
    labels: dict[str, Any],
    task: dict[str, Any],
) -> None:
    if (
        execution.status not in {"claimed", "running"}
        or not token.task_id
        or not token.subtask_id
    ):
        raise _revoked()
    first = str(labels.get("projectAutomationSubtaskId") or "")
    managed = intent.get("managed_task")
    if managed is not None and (
        not isinstance(managed, dict)
        or type(managed.get("assistant_subtask_id")) is not int
        or managed["assistant_subtask_id"] <= 0
        or str(managed.get("assistant_subtask_id")) != first
        or managed.get("task_id", token.task_id) != token.task_id
        or managed.get("user_id", token.user_id) != token.user_id
        or managed.get("team_id", execution.team_id) != execution.team_id
    ):
        raise _revoked()
    spec = task.get("spec")
    stage = spec.get("currentStage") if isinstance(spec, dict) else None
    pipeline_source_id = None
    if type(stage) is int and stage > 0:
        pipeline_source_id = _require_pipeline_binding(
            token, execution, intent, labels, task
        )
    else:
        current = str(labels.get("projectAutomationManagerSubtaskId") or first)
        if current != str(token.subtask_id) or (managed and first != current):
            raise _revoked()
    if not live_managed_assistant(
        db,
        task_id=token.task_id,
        user_id=token.user_id,
        team_id=execution.optional_team_id,
        assistant_id=token.subtask_id,
        pipeline_source_id=pipeline_source_id,
    ):
        raise _revoked()


def _bind_execution(
    db: Session,
    token: MCPAuthInfo,
    labels: dict[str, Any],
    context: dict[str, str],
    *,
    task: dict[str, Any],
    manager_operation: bool,
) -> None:
    """Resolve the managed dispatch identity from its owning execution."""
    execution_id = str(labels["projectRobotExecutionId"])
    if not execution_id.isdecimal():
        raise _revoked()
    execution = db.get(LoopItemExecution, int(execution_id))
    if (
        not execution
        or execution.optional_backend_task_id != token.task_id
        or execution.executor_owner_user_id != token.user_id
        or str(execution.cloud_project_id) != context["space_id"]
        or execution.loop_item_id != context["item_id"]
    ):
        raise _revoked()
    intent = execution.execution_intent
    origin = intent.get("origin_context")
    if not isinstance(origin, dict):
        raise _revoked()
    role = origin.get("dispatch_role")
    if not role or not isinstance(role, str):
        raise _revoked()
    # The managed Task labels a group member as an executor.
    if (
        context["dispatch_role"]
        and context["dispatch_role"] != role
        and not (role == "member" and is_executor(context))
    ):
        raise _revoked()
    context["dispatch_role"] = context["dispatch_role"] or role
    for field in ("dispatch_id", "manager_agent_id"):
        current = str(origin.get(field) or "")
        if context[field] and context[field] != current:
            raise _revoked()
        context[field] = current
    # Manager admission checks its own locked assistant and permits an exact
    # receipt replay after completion. Ordinary board tools require a live turn.
    if manager_operation and execution.execution_environment == "wegent":
        return
    _require_live_turn(db, token, execution, intent, labels, task)
    if origin.get("dispatch_protocol_version") == 2:
        item = db.get(LoopItem, execution.loop_item_id)
        if (
            not item
            or not loop_datetime_value_is_unset(item.deleted_at)
            or str(item.cloud_project_id) != context["space_id"]
            or current_dispatch_id(item) != context["dispatch_id"]
        ):
            raise _revoked()


def validate_dispatch(
    db: Session,
    token: MCPAuthInfo,
    labels: dict[str, Any],
    context: dict[str, str],
    *,
    task: dict[str, Any],
    manager_operation: bool,
) -> None:
    """Never convert a signed dispatch into a personal session on lookup failure."""
    signed = {
        "dispatch_id": token.dispatch_id,
        "dispatch_role": token.dispatch_role,
        "manager_agent_id": token.manager_agent_id,
    }
    scoped = token.project_group_execution or any(signed.values())
    delegated = labels.get("source") == "project_automation" and (
        labels.get("dispatchRole") or labels.get("projectGroupExecution")
    )
    if not (scoped or delegated or manager_operation):
        return
    if not context or (
        token.project_group_execution and labels.get("projectGroupExecution") is False
    ):
        raise _revoked()
    execution_id = labels.get("projectRobotExecutionId")
    if execution_id:
        _bind_execution(
            db, token, labels, context, task=task, manager_operation=manager_operation
        )
    elif token.project_group_execution and not token.dispatch_role:
        # Group-only signatures derive their role from the managed execution.
        raise _revoked()
    if not context["dispatch_role"] or any(
        value is not None and value != context[field] for field, value in signed.items()
    ):
        raise _revoked()
    if execution_id:
        return
    turn = labels.get("projectAutomationManagerSubtaskId") or labels.get(
        "projectAutomationSubtaskId"
    )
    if turn is not None and str(turn) != str(token.subtask_id):
        raise _revoked()


def require_action(context: dict[str, str], action: str) -> None:
    role = context.get("dispatch_role", "")
    if not role or role.strip() in {"manager", "leader", "manager_review"}:
        return
    if not is_executor(context) or action not in _EXECUTOR_ACTIONS:
        raise failure(
            "scope_violation", "Dispatch role cannot perform this operation", 403
        )


def resolve_space_id(
    context: dict[str, str], requested: str, *, action: str | None = None
) -> str:
    if action is not None:
        require_action(context, action)
    scoped = context.get("space_id", "")
    if scoped and requested and requested != scoped:
        raise ValueError("Space does not match the authenticated board task")
    resolved = requested or scoped
    if not resolved:
        raise ValueError("space_id is required")
    return resolved


def identity(db: Session, token: MCPAuthInfo) -> str:
    from app.mcp_server.tools import wework_space as single

    return digest([token.user_id, token.task_id, single._board_context(db, token)])


def project(
    db: Session,
    token: MCPAuthInfo,
    space: dict[str, Any],
    *,
    item_id: str | None = None,
    action: str = "get_board_item",
) -> CloudProject:
    if space["project_store"] != "backend":
        raise failure(
            "unsupported_operation", "This MCP server cannot access local devices"
        )
    return target(db, token, space["space_id"], item_id, action=action)[0]


def target(
    db: Session,
    token: MCPAuthInfo,
    space_id: str,
    item_id: str | None,
    *,
    action: str,
) -> tuple[CloudProject, str]:
    """Resolve the authenticated defaults and authorize the actual Issue together."""
    from app.mcp_server.tools import wework_space as single

    context = single._board_context(db, token)
    resolved = resolve_space_id(context, space_id, action=action)
    value = single._project(db, resolved, token.user_id)
    executor = is_executor(context)
    if item_id is None and not executor:
        return value, ""
    bound = context.get("item_id")
    item_id = item_id or bound
    if not item_id:
        raise ValueError("item_id is required")
    if executor and item_id != bound:
        if action not in _PARENT_READS:
            raise failure(
                "scope_violation", "This operation requires the delegated Issue", 403
            )
        child = single._visible_item(db, value, context["item_id"], token.user_id)
        parent = child.get("parent_id") if isinstance(child, dict) else child.parent_id
        if parent != item_id:
            raise failure(
                "scope_violation", "Target is outside the delegated Issue", 403
            )
    return value, item_id


def ref(project_id: str) -> dict[str, str]:
    return {"project_store": "backend", "space_id": str(project_id)}
