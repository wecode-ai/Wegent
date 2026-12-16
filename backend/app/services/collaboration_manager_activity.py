# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Expose a resumed manager before it makes a decision or asks for input."""

import hashlib
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.delivery import LoopItem, ProjectChatAgent, loop_datetime_is_unset
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.user import User
from app.schemas.project_chat import LoopItemExecutionManagerStatus
from app.services.collaboration_human_assignments import (
    collaboration_human_assignment_status,
)
from app.services.collaboration_manager_decisions import _require_manager_dispatch
from app.services.collaboration_round_assignment import assign_round_owner
from app.services.device.identity import same_owned_device
from app.services.loop_item_events import publish_loop_item_changed
from app.services.loop_item_executions.profile import WeworkExecutionProfileError
from app.services.loop_item_executions.service import (
    WeworkRuntimeConfigurationError,
    loop_item_execution_service,
)
from app.services.project_chat.runtime_binding import (
    bind_collaboration_manager_activity,
    collaboration_manager_task_id,
    resumed_manager_task_id,
)


def project_collaboration_manager_activity(
    db: Session,
    *,
    project_id: int,
    user_id: int,
    values: LoopItemExecutionManagerStatus,
) -> tuple[ProjectChatMessage, bool, dict[str, Any] | None]:
    """Bind the exact next manager session and return ownership once per round."""
    item = (
        db.query(LoopItem)
        .filter_by(
            id=values.loop_item_id,
            cloud_project_id=str(project_id),
            resource_type="task",
        )
        .filter(loop_datetime_is_unset(LoopItem.deleted_at))
        .populate_existing()
        .with_for_update()
        .one_or_none()
    )
    if item is None:
        raise HTTPException(404, "Issue not found")
    from app.services.issue_coordination import (
        coordination_activity,
        require_manager_reply,
    )

    root = coordination_activity(db, item, values.dispatch_id)
    messages = (
        db.query(ProjectChatMessage)
        .filter_by(project_id=str(project_id), task_id=item.id)
        .filter(loop_datetime_is_unset(ProjectChatMessage.deleted_at))
    )
    last_batch = root.metadata_json.get("last_batch") if root else None
    if last_batch:
        # Protocol v2 records the only batch eligible for a fresh manager turn.
        previous = messages.filter_by(message_id=last_batch).one_or_none()
        if (
            previous
            and previous.metadata_json.get("coordination_round_id") != values.round_id
        ):
            raise HTTPException(409, "Collaboration round has been superseded")
    else:
        rounds = messages.all()
        previous = next(
            (
                row
                for row in rounds
                if (row.metadata_json or {}).get("activity_type")
                == "manager_assignment"
                and row.metadata_json.get("dispatch_id") == values.dispatch_id
                and row.metadata_json.get("coordination_round_id") == values.round_id
            ),
            None,
        )
    if (
        previous is None
        or previous.metadata_json.get("activity_type") != "manager_assignment"
        or previous.metadata_json.get("dispatch_id") != values.dispatch_id
    ):
        raise HTTPException(409, "Collaboration round was not found")
    manager, dispatch = _require_manager_dispatch(
        db,
        project_id=project_id,
        item=item,
        dispatch_id=values.dispatch_id,
        manager_agent_id=previous.agent_id,
    )
    if dispatch.executor_owner_user_id != user_id or not same_owned_device(
        db,
        user_id=user_id,
        left_device_id=dispatch.runtime_device_id,
        right_device_id=values.runtime_device_id,
    ):
        raise HTTPException(403, "Manager Runtime is not owned by the caller")
    previous_task = collaboration_manager_task_id(db, dispatch, previous)
    legacy_task = resumed_manager_task_id(previous_task, values.round_id)
    assignments = previous.metadata_json.get("dispatch_assignments") or []
    if values.runtime_task_id not in {
        previous_task,
        legacy_task,
    } or not _round_finished(db, project_id, item.id, assignments):
        raise HTTPException(409, "Manager resume does not match a finished round")
    message_id = _resume_message_id(values.dispatch_id, values.round_id)
    existing = messages.filter_by(message_id=message_id).one_or_none()
    profiles = None
    reply_id = previous.metadata_json.get("manager_reply_execution_id")
    reply = None
    if reply_id:
        if (
            not root
            or root.status != "active"
            or root.metadata_json.get("manager_reply_execution_id") != reply_id
            or last_batch != previous.message_id
        ):
            raise HTTPException(409, "Manager round is no longer active")
        reply = require_manager_reply(db, dispatch, reply_id)
        if reply.status not in {"claimed", "running", "completed"}:
            raise HTTPException(409, "Manager reply is no longer resumable")
    if values.refresh_runtime_profiles:
        if not last_batch and any(
            row.id > previous.id
            and (row.metadata_json or {}).get("activity_type") == "manager_assignment"
            and row.metadata_json.get("dispatch_id") == values.dispatch_id
            for row in rounds
        ):
            raise HTTPException(409, "Collaboration round has been superseded")
        if root and root.metadata_json.get("manager_reply_execution_id") != reply_id:
            raise HTTPException(409, "Manager round has been superseded")
        if reply:
            profiles = _refresh_runtime_profiles(db, reply, batch_id=previous.id)
        else:
            profiles = _refresh_runtime_profiles(db, dispatch)
    if existing is not None:
        return existing, False, profiles
    activity = _new_manager_activity(
        project_id, item.id, manager, values, message_id, values.runtime_task_id
    )
    db.add(activity)
    db.flush()
    bind_collaboration_manager_activity(
        db, dispatch=dispatch, activity=activity, item=item
    )
    assign_round_owner(
        db,
        item=item,
        assignments=[
            {
                "assignee_type": "agent",
                "agent_id": manager.id,
                "agent_name": activity.sender_name,
            }
        ],
        user_id=(reply or dispatch).assigner_user_id,
        manager=manager,
    )
    db.flush()
    db.commit()
    publish_loop_item_changed(
        db, item=item, reason="collaboration_manager_resume", actor_user_id=user_id
    )
    db.refresh(activity)
    return activity, True, profiles


def _refresh_runtime_profiles(
    db: Session, dispatch: LoopItemExecution, *, batch_id: int = 0
) -> dict[str, Any]:
    """Recompile the original dispatch's model credentials for the next turn."""
    from app.services.auth import create_task_token
    from app.services.collaboration_revocation import execution_authorized

    if (
        (
            dispatch.status not in {"claimed", "running"}
            and not (batch_id and dispatch.status == "completed")
        )
        or not dispatch.execution_device_id
        or not dispatch.runtime_device_id
    ):
        raise HTTPException(409, "Collaboration dispatch is not running")
    if not batch_id and not execution_authorized(db, dispatch):
        raise HTTPException(403, "Collaboration execution authority is revoked")
    try:
        payload = loop_item_execution_service.build_executor_runtime_payload(
            db,
            execution=dispatch,
            execution_target_id=dispatch.execution_device_id,
            executor_device_id=dispatch.runtime_device_id,
        )
    except (WeworkRuntimeConfigurationError, WeworkExecutionProfileError) as exc:
        raise HTTPException(
            503, "Collaboration Runtime profiles are unavailable"
        ) from exc
    manager = payload if batch_id else payload["managerRuntimeRequest"]
    request = manager["executionRequest"]
    # The device supplies runtime credentials, but a resumed comment still
    # acts as the admitted commenter, matching the initial device pull.
    actor_id, actor_name = request["user_id"], request["user_name"]
    if batch_id and actor_id != dispatch.assigner_user_id:
        commenter = db.get(User, dispatch.assigner_user_id)
        if not commenter:
            raise HTTPException(403, "Manager reply author is unavailable")
        actor_id, actor_name = commenter.id, commenter.user_name
    return {
        "manager_callback_token": create_task_token(
            task_id=0,
            subtask_id=batch_id,
            user_id=actor_id,
            user_name=actor_name,
            project_group_execution=True,
            device_manager_execution_id=dispatch.id,
        ),
        "manager_model_config": request.get("model_config") or {},
        "manager_model_selection": manager.get("modelSelection"),
        "member_runtime_profiles": (
            payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"]
            if batch_id
            else payload["memberRuntimeProfiles"]
        ),
    }


def assignment_state(db: Session, project_id: int, item_id: str, entry: dict) -> str:
    if entry.get("assignee_type") == "human":
        state = collaboration_human_assignment_status(
            db,
            project_id=project_id,
            issue_id=item_id,
            human_assignment_id=str(entry.get("human_assignment_id") or ""),
            include_result=False,
        )["status"]
    elif entry.get("execution_id"):
        admitted = db.get(LoopItemExecution, entry["execution_id"])
        if (
            admitted is None
            or admitted.cloud_project_id != str(project_id)
            or admitted.loop_item_id != item_id
        ):
            return "unavailable"
        current = (
            db.query(LoopItemExecution)
            .filter_by(
                execution_scope=admitted.execution_scope,
                cloud_project_id=str(project_id),
                loop_item_id=item_id,
            )
            .order_by(LoopItemExecution.id.desc())
            .first()
        )
        state = current.status if current is not None else None
    else:
        state = entry.get("status")
    return state or "unavailable"


def terminal_assignment(status: str) -> bool:
    return status in {"completed", "failed", "cancelled"}


def _round_finished(
    db: Session, project_id: int, item_id: str, assignments: list[dict]
) -> bool:
    return bool(assignments) and all(
        terminal_assignment(assignment_state(db, project_id, item_id, entry))
        for entry in assignments
    )


def _new_manager_activity(
    project_id: int,
    item_id: str,
    manager: ProjectChatAgent,
    values: LoopItemExecutionManagerStatus,
    message_id: str,
    expected_task: str,
) -> ProjectChatMessage:
    return ProjectChatMessage(
        message_id=message_id,
        client_message_id=message_id,
        project_id=str(project_id),
        task_id=item_id,
        sender_type="agent",
        sender_id=manager.id,
        sender_name=manager.title or manager.name or "AI manager",
        message_type="text",
        content="",
        metadata_json={
            "activity_type": "manager_execution",
            "dispatch_role": "manager",
            "dispatch_id": values.dispatch_id,
            "coordination_round_id": values.round_id,
            "manager_runtime_task_id": expected_task,
        },
        agent_id=manager.id,
        status="pending",
    )


def _resume_message_id(dispatch_id: str, round_id: str) -> str:
    identity = f"manager-resume:{dispatch_id}:{round_id}"
    return hashlib.sha256(identity.encode()).hexdigest()


def finish_manager_planning(
    db: Session, batch: ProjectChatMessage
) -> ProjectChatMessage | None:
    """Close the exact planning card when its signed turn hands off work.

    The original comment execution is already terminal. Its Runtime events
    cannot settle a later planning turn that reuses the same conversation.
    """
    from app.services.issue_coordination import manager_round_turn

    metadata = batch.metadata_json
    dispatch_id = metadata["dispatch_id"]
    round_id = metadata["coordination_round_id"]
    activity = (
        db.query(ProjectChatMessage)
        .filter_by(
            message_id=_resume_message_id(dispatch_id, round_id),
            project_id=batch.project_id,
            task_id=batch.task_id,
            sender_type="agent",
            agent_id=batch.agent_id,
            runtime_task_id=metadata["manager_runtime_task_id"],
        )
        .filter(
            ProjectChatMessage.status.in_(("pending", "streaming")),
            loop_datetime_is_unset(ProjectChatMessage.deleted_at),
        )
        .populate_existing()
        .with_for_update()
        .one_or_none()
    )
    if (
        not activity
        or activity.metadata_json.get("activity_type") != "manager_execution"
        or activity.metadata_json.get("dispatch_id") != dispatch_id
        or activity.metadata_json.get("coordination_round_id") != round_id
    ):
        return None
    activity.status = "completed"
    activity.metadata_json = {
        **activity.metadata_json,
        "run_status": "succeeded",
        "runtime_turn_id": manager_round_turn(batch),
        "activity_at": datetime.now(timezone.utc).isoformat(),
    }
    return activity
