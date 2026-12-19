# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Authenticated Backend project-space tools for Wegent board tasks.

Board-originated Wegent Tasks use this remote server from both ChatShell and
Executor. Ordinary Wework Tasks keep using Executor's native stdio server.
"""

from __future__ import annotations

import base64
import logging
from io import BytesIO
from typing import Any

from fastapi import HTTPException
from sqlalchemy import inspect
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import SessionLocal
from app.mcp_server.auth import MCPAuthInfo
from app.mcp_server.tools.decorator import mcp_tool
from app.mcp_server.tools.wework_space_assignment import prepare_manager_handoff
from app.models.cloud_project import LoopItemTaskBinding
from app.models.delivery import (
    CloudProject,
    Delivery,
    DeliveryAsset,
    LoopItem,
    loop_datetime_is_unset,
)
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.cloud_file import CloudFileResponse
from app.schemas.cloud_project import CloudProjectCreate, CloudProjectUpdate
from app.schemas.delivery import (
    DeliveryAssetResponse,
    DeliveryCreate,
    DeliveryDetailResponse,
    DeliveryFinalize,
    DeliveryResponse,
    LoopItemAttachmentResponse,
    LoopItemCreate,
    LoopItemReorder,
    LoopItemResponse,
    LoopItemUpdate,
)
from app.schemas.project_chat import LoopItemAssign, ProjectChatMention
from app.services.board_tools import access, candidates
from app.services.board_tools.creation import create_native_issue, select_creation_rule
from app.services.cloud_files import cloud_file_service
from app.services.cloud_projects.access import require_cloud_project_role
from app.services.cloud_projects.service import cloud_project_service
from app.services.collaboration_manager_decisions import (
    apply_collaboration_manager_decision,
)
from app.services.delivery import delivery_service
from app.services.loop_items.external_provider import external_loop_item_provider
from app.services.loop_items.provider_router import (
    loop_item_attachment_provider_router,
    loop_item_provider_router,
)
from app.services.loop_items.service import loop_item_service
from app.services.project_automation_execution import project_automation_execution
from app.services.project_chat.issue_comments import (
    add_issue_comment,
    list_issue_comments,
)
from app.services.project_internal_events import rule_subscription_id
from app.stores.tasks import task_store

BOARD_TASK_SOURCES = {
    "project_automation",
}
MAX_INLINE_CONTENT_BYTES = 1024 * 1024
logger = logging.getLogger(__name__)


def _user(db: Session, user_id: int) -> User:
    user = db.get(User, user_id)
    if user is None:
        raise ValueError("Authenticated user no longer exists")
    return user


def _task_labels(task_json: dict[str, Any]) -> dict[str, Any]:
    metadata = task_json.get("metadata")
    labels = metadata.get("labels") if isinstance(metadata, dict) else None
    return labels if isinstance(labels, dict) else {}


def _board_context(db: Session, token_info: MCPAuthInfo) -> dict[str, str]:
    if token_info.auth_type != "task" or token_info.task_id == 0:
        return {}
    # Optional sections repeat the same lookup. Each batch write commits on
    # its own, so transaction identity must change before the next admission.
    cached = db.info.get("wework_board_context")
    if cached and cached[0] is db.get_transaction() and cached[1] == token_info:
        return cached[2]
    context = _context_from_task(db, token_info)
    transaction = db.get_transaction()
    if context and transaction is not None:
        db.info["wework_board_context"] = (transaction, token_info, context)
    return context


def _context_from_task(
    db: Session,
    token_info: MCPAuthInfo,
    *,
    manager_operation: bool = False,
) -> dict[str, str]:
    task = (
        task_store.get_active_task(
            db, task_id=token_info.task_id, owner_user_id=token_info.user_id
        )
        if token_info.task_id
        else None
    )
    task_json = task.json if task and isinstance(task.json, dict) else {}
    labels = _task_labels(task_json)
    source = str(labels.get("source") or "")
    project_id = str(labels.get("weworkSpaceProjectId") or "")
    item_id = str(labels.get("weworkSpaceTaskId") or "")
    context = {
        "source": source,
        "space_id": project_id,
        "item_id": item_id,
        "project_automation_run_id": str(labels.get("projectAutomationRunId") or ""),
        "dispatch_id": str(labels.get("dispatchId") or ""),
        "dispatch_task_id": str(labels.get("taskId") or ""),
        "dispatch_role": str(labels.get("dispatchRole") or ""),
        "manager_agent_id": str(labels.get("managerAgentId") or ""),
    }
    if source not in BOARD_TASK_SOURCES or not project_id or not item_id:
        context = {}
    access.validate_dispatch(
        db,
        token_info,
        labels,
        context,
        task=task_json,
        manager_operation=manager_operation,
    )
    return context


def _manager_board_context(db: Session, token_info: MCPAuthInfo) -> dict[str, str]:
    """Return the current board item scope for an authenticated manager Task."""

    if token_info.auth_type != "task" or token_info.task_id is None:
        raise ValueError("Dispatch management requires Task authentication")
    context = _context_from_task(db, token_info, manager_operation=True)
    if context.get("dispatch_role") != "manager":
        raise ValueError("Authenticated Task is not a dispatch manager")
    return context


def _space_id(
    db: Session,
    token_info: MCPAuthInfo,
    requested: str = "",
    *,
    action: str | None = None,
) -> str:
    return access.resolve_space_id(
        _board_context(db, token_info), requested, action=action
    )


def _project(db: Session, project_id: str, user_id: int) -> CloudProject:
    return require_cloud_project_role(
        db, int(project_id), user_id, BaseRole.Viewer
    ).project


def _project_view(project: CloudProject) -> dict[str, Any]:
    metadata = project.metadata_json if isinstance(project.metadata_json, dict) else {}
    return {
        "id": str(project.id),
        "project_key": project.project_key,
        "name": project.title or project.name or "",
        "description": project.description or "",
        "task_provider": metadata.get("task_provider", "local"),
        "tags": metadata.get("tags", []),
        "version": project.version,
        "membership_mode": project.membership_mode,
    }


def _item_view(db: Session, item: LoopItem, user_id: int) -> dict[str, Any]:
    values = loop_item_service.response_values(db, item, user_id)
    return LoopItemResponse.model_validate(values).model_dump(mode="json")


def _visible_item(
    db: Session, project: CloudProject, item_id: str, user_id: int
) -> LoopItem | dict[str, object]:
    """Authorize with the current provider without building unused Issue details."""
    if project.task_provider in {"github", "gitlab"}:
        values = external_loop_item_provider.get(db, item_id, user_id)
        if str(values.get("cloud_project_id")) != str(project.id):
            raise ValueError("Board item not found in this space")
        return values
    item = loop_item_service.get(db, item_id, user_id)
    if str(item.cloud_project_id) != str(project.id):
        raise ValueError("Board item not found in this space")
    return item


def _read_item(
    db: Session, project: CloudProject, item_id: str, user_id: int
) -> dict[str, Any]:
    item = _visible_item(db, project, item_id, user_id)
    if isinstance(item, dict):
        return LoopItemResponse.model_validate(item).model_dump(mode="json")
    return _item_view(db, item, user_id)


def _update_item(
    db: Session,
    project: CloudProject,
    item_id: str,
    user_id: int,
    values: LoopItemUpdate,
) -> LoopItem | None:
    if project.task_provider in {"github", "gitlab"}:
        external_loop_item_provider.update(db, item_id, user_id, values)
        return db.get(LoopItem, item_id)
    return loop_item_service.update(db, item_id, user_id, values)


def _list_items(
    db: Session, project: CloudProject, user_id: int, *, participating: bool = False
) -> list[dict[str, Any]]:
    if project.task_provider not in {"github", "gitlab"}:
        return [
            _item_view(db, item, user_id)
            for item in loop_item_service.list(
                db, project.id, user_id, participating=participating
            )
        ]
    values = external_loop_item_provider.list(db, project.id, user_id)
    if participating:
        from app.services.loop_items.participation import participating_item_filter

        participating_ids = {
            item_id
            for (item_id,) in db.query(LoopItem.id).filter(
                LoopItem.cloud_project_id == str(project.id),
                loop_datetime_is_unset(LoopItem.deleted_at),
                participating_item_filter(user_id),
            )
        }
        values = [value for value in values if value["id"] in participating_ids]
    return [
        LoopItemResponse.model_validate(value).model_dump(mode="json")
        for value in values
    ]


def _attachment_ids(db: Session, item_id: str, user_id: int) -> set[str]:
    values = loop_item_attachment_provider_router.list(db, item_id, user_id)
    result: set[str] = set()
    for value in values:
        if isinstance(value, dict):
            result.add(str(value.get("id") or ""))
        else:
            result.add(str(getattr(value, "id", "")))
    return result


def _decode_upload(content_text: str, content_base64: str) -> bytes:
    if content_base64:
        try:
            return base64.b64decode(content_base64, validate=True)
        except ValueError as exc:
            raise ValueError("content_base64 is invalid") from exc
    if content_text:
        return content_text.encode()
    raise ValueError("content_text or content_base64 is required")


def _content_view(content: bytes, content_type: str, filename: str) -> dict[str, Any]:
    if len(content) > MAX_INLINE_CONTENT_BYTES:
        raise ValueError("Content exceeds the 1 MiB MCP inline read limit")
    result: dict[str, Any] = {
        "filename": filename,
        "content_type": content_type,
        "size_bytes": len(content),
        "content_base64": base64.b64encode(content).decode(),
    }
    if content_type.startswith("text/") or content_type in {
        "application/json",
        "application/xml",
    }:
        result["content_text"] = content.decode(errors="replace")
    return result


def _delivery_view(db: Session, delivery: Delivery) -> dict[str, Any]:
    return DeliveryResponse.model_validate(
        {
            **delivery.__dict__,
            "assets": delivery_service.list_assets(db, delivery.id),
            "fulfillments": delivery_service.fulfillment_values(delivery),
        }
    ).model_dump(mode="json")


def _delivery_binding(
    db: Session, token_info: MCPAuthInfo, item_id: str
) -> LoopItemTaskBinding:
    if token_info.auth_type != "task" or token_info.task_id is None:
        raise ValueError("Delivery writes require an authenticated board Task")
    binding = (
        db.query(LoopItemTaskBinding)
        .filter(
            LoopItemTaskBinding.loop_item_id == item_id,
            LoopItemTaskBinding.task_user_id == token_info.user_id,
            LoopItemTaskBinding.backend_task_id == token_info.task_id,
            loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
        )
        .first()
    )
    if binding is None:
        raise ValueError("Authenticated Task is not bound to this board item")
    return binding


def _delivery_draft_for_binding(
    db: Session,
    token_info: MCPAuthInfo,
    item_id: str,
    delivery_id: str,
) -> tuple[Delivery, LoopItemTaskBinding]:
    binding = _delivery_binding(db, token_info, item_id)
    delivery = delivery_service.get_delivery(db, delivery_id, token_info.user_id)
    if (
        delivery.loop_item_id != item_id
        or delivery.status != "draft"
        or delivery.source_task_binding_id != binding.id
    ):
        raise ValueError("Delivery draft does not belong to the authenticated Task")
    return delivery, binding


@mcp_tool(server="wework_space")
def get_current_context(token_info: MCPAuthInfo) -> dict[str, Any]:
    """Resolve the authenticated board Task to its current space and board item."""

    with SessionLocal() as db:
        context = _board_context(db, token_info)
        if not context:
            raise ValueError("Authenticated Task is not a Wegent board execution")
        project = _project(db, context["space_id"], token_info.user_id)
        return {
            **context,
            "space": _project_view(project),
            "space_ref": {"project_store": "backend", "space_id": str(project.id)},
            "item": _read_item(db, project, context["item_id"], token_info.user_id),
        }


@mcp_tool(server="wework_space")
def submit_workflow_plan(
    token_info: MCPAuthInfo, plan: dict[str, Any]
) -> dict[str, Any]:
    """Assign a round of Issue work from the authenticated manager Task."""
    from app.api.endpoints.loop_item_executions import admit_collaboration_batch
    from app.schemas.project_chat import LoopItemExecutionBatchCreate

    with SessionLocal() as db:
        context = _manager_board_context(db, token_info)
        values = LoopItemExecutionBatchCreate(
            loop_item_id=context["item_id"],
            dispatch_id=context["dispatch_id"],
            round_id=plan.get("round_id"),
            items=plan.get("items"),
            manager_agent_id=context["manager_agent_id"],
            manager_runtime_task_id=str(token_info.subtask_id),
        )
        return admit_collaboration_batch(
            db,
            int(context["space_id"]),
            values,
            _user(db, token_info.user_id),
            signed_in=False,
            task_id=token_info.task_id,
            subtask_id=token_info.subtask_id,
        )


@mcp_tool(server="wework_space")
def update_issue_status(
    token_info: MCPAuthInfo,
    idempotency_key: str,
    target_status: str,
    reason: str,
    comment: str = "",
) -> dict[str, Any]:
    """Update the current Issue after an explicit manager decision."""

    with SessionLocal() as db:
        context = _manager_board_context(db, token_info)
        project = _project(db, context["space_id"], token_info.user_id)
        decision = apply_collaboration_manager_decision(
            db,
            project_id=project.id,
            item_id=context["item_id"],
            user_id=token_info.user_id,
            dispatch_id=context["dispatch_id"],
            manager_agent_id=context["manager_agent_id"],
            task_id=token_info.task_id,
            subtask_id=token_info.subtask_id,
            idempotency_key=idempotency_key,
            target_status=target_status,
            reason=reason,
            comment=comment,
        )
        return _item_view(db, decision.item, token_info.user_id)


@mcp_tool(server="wework_space")
def create_space(
    token_info: MCPAuthInfo,
    name: str,
    project_key: str = "",
    description: str = "",
) -> dict[str, Any]:
    """Create a Backend project space; user authentication is required."""

    if token_info.auth_type == "task":
        raise ValueError("Board Tasks cannot create project spaces")
    with SessionLocal() as db:
        created = cloud_project_service.create(
            db,
            token_info.user_id,
            CloudProjectCreate(
                name=name,
                project_key=project_key or None,
                description=description,
            ),
        )
        return _project_view(created)


@mcp_tool(server="wework_space")
def update_space(
    token_info: MCPAuthInfo,
    project: dict[str, Any],
    space_id: str = "",
) -> dict[str, Any]:
    """Update project name, description, tags or membership_mode at its current version."""

    with SessionLocal() as db:
        resolved = _space_id(db, token_info, space_id, action="update_space")
        if project.keys() - {
            "version",
            "name",
            "description",
            "tags",
            "membership_mode",
        }:
            raise ValueError("Unsupported project field for update_space")
        if "membership_mode" in project:
            from app.services.board_tools.members import require_personal_context

            require_personal_context(db, token_info)
        updated = cloud_project_service.update(
            db,
            int(resolved),
            token_info.user_id,
            CloudProjectUpdate.model_validate(project),
        )
        return _project_view(updated)


@mcp_tool(
    server="wework_space",
    description=(
        "List project Issues (事项), distinct from personal tasks and conversations. "
        "Use the current project's space_id for unqualified Issue requests. "
        "Identify the project and Issue ID in results; for an empty result, "
        "state that the queried project has no matching Issues."
    ),
)
def list_board_items(
    token_info: MCPAuthInfo, space_id: str = "", participating: bool = False
) -> list[dict[str, Any]] | dict[str, Any]:
    """List project Issues (事项), distinct from personal tasks and conversations."""

    with SessionLocal() as db:
        context = _board_context(db, token_info)
        if participating and access.is_executor(context):
            raise ValueError("Executor cannot enumerate participating Issues")
        resolved = access.resolve_space_id(context, space_id, action="list_board_items")
        project = _project(db, resolved, token_info.user_id)
        items = _list_items(
            db, project, token_info.user_id, participating=participating
        )
        return {"items": items, "participation": "mine"} if participating else items


@mcp_tool(name="create_board_item", server="wework_space")
async def _create_board_item_tool(
    token_info: MCPAuthInfo, item: dict[str, Any], space_id: str = ""
) -> dict[str, Any]:
    """Create a board item and activate an assigned Wegent robot if present."""

    try:
        return await create_board_item(token_info, item, space_id)
    except HTTPException as error:
        detail = error.detail
        if (
            error.status_code == 409
            and isinstance(detail, dict)
            and detail.get("code")
            in {"automation_selection_required", "automation_selection_stale"}
        ):
            return {"error": {**detail, "retryable": False}}
        raise


async def create_board_item(
    token_info: MCPAuthInfo, item: dict[str, Any], space_id: str = ""
) -> dict[str, Any]:
    from app.services.project_automation_domain import ProjectAutomationEvent
    from app.services.project_event_wakeup import notify_native_events
    from app.services.project_incoming_hooks import project_incoming_hook_service

    with SessionLocal() as db:
        # Check write access before exposing any matching rule names.
        project = require_cloud_project_role(
            db,
            int(_space_id(db, token_info, space_id, action="create_board_item")),
            token_info.user_id,
            BaseRole.Developer,
        ).project
        user = _user(db, token_info.user_id)
        if project.task_provider == "local":
            result, event = create_native_issue(db, project, user, item)
            native = event is not None and bool(
                event.metadata_json.get("feedback_handoff_revision")
            )
            db.commit()
            if event is None:
                return result
            # Read the generated key without opening a new transaction across Redis.
            event_id = str(inspect(event).identity[0])
            if native:
                await notify_native_events([event_id])
                return result
            try:
                await project_incoming_hook_service.process_event(db, event_id)
            except Exception:
                db.rollback()
                logger.exception(
                    "Board MCP automation processing failed project=%s item=%s",
                    project.id,
                    result["id"],
                )
            return _read_item(db, project, result["id"], token_info.user_id)

        values = LoopItemCreate.model_validate(item)
        # External writes cannot be rolled back. Select before the POST without
        # holding rule locks across HTTP. Dispatch rechecks the selected ID.
        provider = project.task_provider
        rule = (
            select_creation_rule(db, project, user.id, values, preview=True)
            if provider in {"github", "gitlab"}
            else None
        )
        automation_id = rule.id if rule is not None else None
        subscription_id = rule_subscription_id(rule) if rule is not None else None
        created = loop_item_provider_router.create(db, project, user, values)
        result = LoopItemResponse.model_validate(created.values).model_dump(mode="json")
        if automation_id is None:
            return result
        try:
            await project_incoming_hook_service.ingest_internal(
                db,
                ProjectAutomationEvent(
                    event_type="task.created",
                    project_id=str(project.id),
                    subject_id=result["id"],
                    source=provider,
                    subscription_id=subscription_id,
                    actor_user_id=user.id,
                    payload=result,
                ),
                automation_id=automation_id,
            )
        except Exception:
            db.rollback()
            logger.exception(
                "Board MCP automation processing failed project=%s item=%s",
                project.id,
                result["id"],
            )
        return _read_item(db, project, result["id"], token_info.user_id)


@mcp_tool(server="wework_space")
def get_board_item(
    token_info: MCPAuthInfo, space_id: str = "", item_id: str = ""
) -> dict[str, Any]:
    """Read one board item, defaulting to the authenticated Task's item."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="get_board_item"
        )
        return _read_item(db, project, resolved_item_id, token_info.user_id)


@mcp_tool(server="wework_space")
def get_assignment_candidates(
    token_info: MCPAuthInfo, space_id: str = ""
) -> dict[str, Any]:
    """List project members, agents and saved role assignments under groups."""

    with SessionLocal() as db:
        resolved = _space_id(
            db, token_info, space_id, action="get_assignment_candidates"
        )
        project = _project(db, resolved, token_info.user_id)
        return candidates.read(db, project, token_info.user_id)


@mcp_tool(server="wework_space")
def send_notification(
    token_info: MCPAuthInfo,
    title: str,
    body: str,
    recipient_user_id: int | None = None,
    space_id: str = "",
    item_id: str = "",
    url: str | None = None,
) -> dict[str, Any]:
    """Send a persistent Wework notification and push to connected IM.

    No project or Issue is required to notify yourself. Omit recipient_user_id
    to notify the current user. Set url="wework://boards" to open the board
    homepage when clicked; project/Issue and device task wework:// links are
    also supported. This click action does not open the page immediately.
    Assignments already
    notify their new human owner by default; do not send duplicate alerts.
    """
    from app.schemas.wework_notification import NotificationCreate, NotificationView
    from app.services.wework_notifications import send_wework_notification

    with SessionLocal() as db:
        context = _board_context(db, token_info)
        access.require_action(context, "send_notification")
        resolved_space = (
            access.resolve_space_id(context, space_id)
            if space_id or context.get("space_id")
            else None
        )
        resolved_item = item_id or context.get("item_id")
        values = NotificationCreate(
            project_id=int(resolved_space) if resolved_space else None,
            item_id=resolved_item,
            recipient_user_id=recipient_user_id,
            url=url,
            title=title,
            body=body,
        )
        row = send_wework_notification(db, user_id=token_info.user_id, values=values)
        return NotificationView.model_validate(row).model_dump(mode="json")


@mcp_tool(server="wework_space")
async def assign_board_item(
    token_info: MCPAuthInfo,
    assignee_type: str,
    assignee_id: str,
    space_id: str = "",
    item_id: str = "",
    notify_assignee: bool = True,
) -> dict[str, Any]:
    """Assign an Issue to a member or agent. Use group with a saved assignment ID
    to include the lead's configured collaborators.
    """

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="assign_board_item"
        )
        current = _read_item(db, project, resolved_item_id, token_info.user_id)
        runner, handoff = (
            prepare_manager_handoff(
                db, token_info, project.id, resolved_item_id, assignee_id
            )
            if assignee_type == "agent"
            else (None, None)
        )
        values = LoopItemAssign(
            version=int(current["version"]),
            runner_selection=runner,
            assignee_type=assignee_type,
            assignee_id=assignee_id,
            notify_assignee=notify_assignee,
            notify_self=True,
        )
        hooks = {"on_agent_enqueued": handoff} if handoff else {}
        if project.task_provider in {"github", "gitlab"}:
            external_loop_item_provider.assign(
                db,
                resolved_item_id,
                token_info.user_id,
                values,
                **hooks,
            )
        else:
            loop_item_service.assign(
                db,
                project_id=project.id,
                item_id=resolved_item_id,
                user_id=token_info.user_id,
                values=values,
                **hooks,
            )
        if handoff and handoff.completed:
            from app.services.loop_item_executions.service import (
                loop_item_execution_service,
            )

            loop_item_execution_service.publish_terminal_projection(
                db, handoff.completed
            )
        return _read_item(db, project, resolved_item_id, token_info.user_id)


@mcp_tool(server="wework_space")
async def update_board_item(
    token_info: MCPAuthInfo,
    item: dict[str, Any],
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Update a board item and activate a newly assigned Wegent robot."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="update_board_item"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        values = LoopItemUpdate.model_validate(item)
        _update_item(
            db,
            project,
            resolved_item_id,
            token_info.user_id,
            values,
        )
        return _read_item(db, project, resolved_item_id, token_info.user_id)


@mcp_tool(server="wework_space")
def list_board_item_comments(
    token_info: MCPAuthInfo,
    space_id: str = "",
    item_id: str = "",
    after_sequence: int = 0,
    limit: int = 200,
) -> list[dict[str, Any]]:
    """Read the latest Issue activity comments, or page forward after a sequence."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="list_board_item_comments"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        return list_issue_comments(
            db,
            user_id=token_info.user_id,
            project_id=str(project.id),
            item_id=resolved_item_id,
            after_sequence=after_sequence,
            limit=limit,
        )


@mcp_tool(server="wework_space")
def add_board_item_comment(
    token_info: MCPAuthInfo,
    body: str,
    space_id: str = "",
    item_id: str = "",
    mentions: list[ProjectChatMention] | None = None,
) -> dict[str, Any]:
    """Post an Issue comment; structured user mentions notify members.

    Resolve members with get_assignment_candidates and pass mentions as
    [{"type": "user", "id": "52", "label": "qindi"}]. Plain @name text does
    not notify. Uses the same recipient authorization and notifications as
    the page; do not send a separate notification for the same mention.
    """

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="add_board_item_comment"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        return add_issue_comment(
            db,
            user_id=token_info.user_id,
            user_name=token_info.user_name,
            project_id=str(project.id),
            item_id=resolved_item_id,
            body=body,
            mentions=mentions,
        )


@mcp_tool(server="wework_space")
def list_space_files(
    token_info: MCPAuthInfo, space_id: str = "", prefix: str = ""
) -> list[dict[str, Any]]:
    """List files and folders in the current Backend project space."""

    with SessionLocal() as db:
        resolved = _space_id(db, token_info, space_id, action="list_space_files")
        return [
            CloudFileResponse.model_validate(value).model_dump(mode="json")
            for value in cloud_file_service.list(
                db, int(resolved), token_info.user_id, prefix or None
            )
        ]


@mcp_tool(server="wework_space")
def read_space_file(
    token_info: MCPAuthInfo, file_id: str, space_id: str = ""
) -> dict[str, Any]:
    """Read a Backend project-space file as inline text/base64 content."""

    with SessionLocal() as db:
        resolved = _space_id(db, token_info, space_id, action="read_space_file")
        file = cloud_file_service.get(db, int(file_id), token_info.user_id)
        if str(file.cloud_project_id) != resolved or not file.object_key:
            raise ValueError("File not found in this space")
        content = cloud_file_service.storage.get_bytes(
            file.object_key, MAX_INLINE_CONTENT_BYTES + 1
        )
        return _content_view(
            content, file.content_type or "application/octet-stream", file.name
        )


def _item_attachments(
    db: Session, project: CloudProject, item_id: str, user_id: int
) -> list[dict[str, Any]]:
    """Read attachment metadata using the authorized caller's Session."""
    _visible_item(db, project, item_id, user_id)
    values = loop_item_attachment_provider_router.list(db, item_id, user_id)
    return [
        LoopItemAttachmentResponse.model_validate(value).model_dump(mode="json")
        for value in values
    ]


@mcp_tool(server="wework_space")
def list_item_attachments(
    token_info: MCPAuthInfo, space_id: str = "", item_id: str = ""
) -> list[dict[str, Any]]:
    """List attachments of a board item."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="list_item_attachments"
        )
        return _item_attachments(db, project, resolved_item_id, token_info.user_id)


@mcp_tool(server="wework_space")
def upload_item_attachment(
    token_info: MCPAuthInfo,
    display_name: str,
    content_text: str = "",
    content_base64: str = "",
    content_type: str = "application/octet-stream",
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Upload inline text/base64 content as a board-item attachment."""

    content = _decode_upload(content_text, content_base64)
    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="upload_item_attachment"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        attachment = loop_item_attachment_provider_router.add(
            db,
            resolved_item_id,
            token_info.user_id,
            display_name,
            content_type,
            BytesIO(content),
            settings.DELIVERY_MAX_ASSET_SIZE_MB * 1024 * 1024,
        )
        return LoopItemAttachmentResponse.model_validate(attachment).model_dump(
            mode="json"
        )


@mcp_tool(server="wework_space")
def read_item_attachment(
    token_info: MCPAuthInfo,
    attachment_id: str,
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Read a board-item attachment as inline text/base64 content."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="read_item_attachment"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        if attachment_id not in _attachment_ids(
            db, resolved_item_id, token_info.user_id
        ):
            raise ValueError("Attachment not found on this board item")
        content, content_type, filename = loop_item_attachment_provider_router.content(
            db, attachment_id, token_info.user_id
        )
        return _content_view(content, content_type, filename)


@mcp_tool(server="wework_space")
def delete_item_attachment(
    token_info: MCPAuthInfo,
    attachment_id: str,
    space_id: str = "",
    item_id: str = "",
) -> dict[str, bool]:
    """Delete a board-item attachment."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="delete_item_attachment"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        if attachment_id not in _attachment_ids(
            db, resolved_item_id, token_info.user_id
        ):
            raise ValueError("Attachment not found on this board item")
        loop_item_attachment_provider_router.delete(
            db, attachment_id, token_info.user_id
        )
        return {"deleted": True}


@mcp_tool(server="wework_space")
def create_delivery(
    token_info: MCPAuthInfo,
    markdown: str = "",
    chat: dict[str, Any] | None = None,
    chat_selection: dict[str, Any] | None = None,
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Create a Delivery draft, optionally snapshotting selected Issue chat messages."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="create_delivery"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        binding = _delivery_binding(db, token_info, resolved_item_id)
        delivery = delivery_service.create_delivery(
            db,
            resolved_item_id,
            token_info.user_id,
            DeliveryCreate.model_validate(
                {
                    "markdown": markdown,
                    "chat": chat,
                    "chat_selection": chat_selection,
                    "source_task": {
                        "deviceId": binding.device_id,
                        "taskId": binding.task_id,
                    },
                }
            ),
        )
        return _delivery_view(db, delivery)


@mcp_tool(server="wework_space")
def upload_delivery_asset(
    token_info: MCPAuthInfo,
    delivery_id: str,
    relative_path: str,
    content_text: str = "",
    content_base64: str = "",
    display_name: str = "",
    content_type: str = "application/octet-stream",
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Upload inline text/base64 content into the authenticated Task's draft."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="upload_delivery_asset"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        _delivery_draft_for_binding(db, token_info, resolved_item_id, delivery_id)
        asset = delivery_service.add_asset(
            db,
            delivery_id,
            token_info.user_id,
            relative_path,
            display_name or relative_path,
            content_type,
            BytesIO(_decode_upload(content_text, content_base64)),
        )
        return DeliveryAssetResponse.model_validate(asset).model_dump(mode="json")


def _item_deliveries(
    db: Session, project: CloudProject, item_id: str, user_id: int
) -> list[dict[str, Any]]:
    """Read delivery summaries using the authorized caller's Session."""
    _visible_item(db, project, item_id, user_id)
    external_loop_item_provider.ensure_shadow(db, item_id, user_id)
    return [
        _delivery_view(db, delivery)
        for delivery in delivery_service.list_deliveries(db, item_id, user_id)
    ]


@mcp_tool(server="wework_space")
def list_deliveries(
    token_info: MCPAuthInfo, space_id: str = "", item_id: str = ""
) -> list[dict[str, Any]]:
    """List immutable deliveries associated with a board item."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="list_deliveries"
        )
        return _item_deliveries(db, project, resolved_item_id, token_info.user_id)


@mcp_tool(server="wework_space")
def read_delivery(
    token_info: MCPAuthInfo, delivery_id: str, space_id: str = "", item_id: str = ""
) -> dict[str, Any]:
    """Read a delivery. Executors must explicitly target a direct parent's item_id."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id or None, action="read_delivery"
        )
        delivery = delivery_service.get_delivery(db, delivery_id, token_info.user_id)
        if resolved_item_id and delivery.loop_item_id != resolved_item_id:
            raise ValueError("Delivery not found on this board item")
        _visible_item(db, project, delivery.loop_item_id, token_info.user_id)
        return DeliveryDetailResponse(
            **_delivery_view(db, delivery),
            markdown=delivery_service.read_markdown(delivery),
            chat=delivery_service.read_chat(delivery),
        ).model_dump(mode="json")


@mcp_tool(server="wework_space")
def download_delivery_asset(
    token_info: MCPAuthInfo,
    delivery_id: str,
    asset_id: str,
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Read a Delivery asset as inline text/base64 content."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="download_delivery_asset"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        delivery = delivery_service.get_delivery(db, delivery_id, token_info.user_id)
        if delivery.loop_item_id != resolved_item_id:
            raise ValueError("Delivery not found on this board item")
        asset = db.get(DeliveryAsset, asset_id)
        if asset is None or asset.delivery_id != delivery_id:
            raise ValueError("Delivery asset not found")
        content = delivery_service.storage.get_bytes(
            asset.object_key, settings.DELIVERY_MAX_ASSET_SIZE_MB * 1024 * 1024
        )
        return _content_view(
            content,
            asset.content_type or "application/octet-stream",
            asset.display_name,
        )


@mcp_tool(
    server="wework_space",
    param_descriptions={
        "fulfillments": (
            "Typed results bound to required_deliverables by requirement_id. "
            "Required when the current stage declares deliverables. Each object must use "
            "one kind: text {requirement_id, kind, text}; file "
            "{requirement_id, kind, asset_ids}; code_snapshot "
            "{requirement_id, kind, asset_id, changed_files, sha256}; git_branch "
            "{requirement_id, kind, remote_url, branch, commit_sha}; pull_request "
            "{requirement_id, kind, provider, url, number, head_branch, base_branch, "
            "head_commit}; url {requirement_id, kind, url, title}."
        )
    },
)
async def finalize_delivery(
    token_info: MCPAuthInfo,
    delivery_id: str,
    fulfillments: list[dict[str, Any]] | None = None,
    space_id: str = "",
    item_id: str = "",
) -> dict[str, Any]:
    """Finalize a Delivery with typed requirement fulfillments."""

    issue_status_changed = False
    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="finalize_delivery"
        )
        item = _read_item(db, project, resolved_item_id, token_info.user_id)
        issue_status_changed = item.get("status") != "completed"
        _delivery_draft_for_binding(db, token_info, resolved_item_id, delivery_id)
        delivery = delivery_service.finalize(
            db,
            delivery_id,
            token_info.user_id,
            DeliveryFinalize.model_validate({"fulfillments": fulfillments or []}),
        )
        result = _delivery_view(db, delivery)
    if issue_status_changed:
        from app.tasks.robot_queue_tasks import consume_queues_background

        await consume_queues_background()
    return result


@mcp_tool(server="wework_space")
def discard_delivery_draft(
    token_info: MCPAuthInfo,
    delivery_id: str,
    space_id: str = "",
    item_id: str = "",
) -> dict[str, bool]:
    """Discard the authenticated Task's unfinished Delivery draft."""

    with SessionLocal() as db:
        project, resolved_item_id = access.target(
            db, token_info, space_id, item_id, action="discard_delivery_draft"
        )
        _visible_item(db, project, resolved_item_id, token_info.user_id)
        _delivery_draft_for_binding(db, token_info, resolved_item_id, delivery_id)
        delivery_service.discard_draft(db, delivery_id, token_info.user_id)
        return {"discarded": True}


@mcp_tool(server="wework_space")
def reorder_board_items(
    token_info: MCPAuthInfo,
    reorder: dict[str, Any],
    space_id: str = "",
) -> list[dict[str, Any]]:
    """Persist the order of board items in one board lane."""

    with SessionLocal() as db:
        resolved = _space_id(db, token_info, space_id, action="reorder_board_items")
        project = _project(db, resolved, token_info.user_id)
        if project.task_provider in {"github", "gitlab"}:
            return _list_items(db, project, token_info.user_id)
        items = loop_item_service.reorder(
            db,
            project.id,
            token_info.user_id,
            LoopItemReorder.model_validate(reorder),
        )
        return [_item_view(db, item, token_info.user_id) for item in items]
