"""Project-scoped dispatch authority for a single Issue assignment."""

import hashlib
import json
import re

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder
from sqlalchemy.orm import Session

from app.models.delivery import LoopItem
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.subtask import SubtaskRole, SubtaskStatus
from app.services.collaboration_permissions import collaboration_permission_service


def current_dispatch_id(item: LoopItem) -> str | None:
    metadata = item.metadata_json or {}
    group_id = (metadata.get("collaboration_group") or {}).get("id")
    key = metadata.get("collaboration_group_assignment_key")
    return f"collaboration-group:{group_id}:{key}" if group_id and key else None


def require_machine_task_scope(
    task_id: int | None, dispatch, device_manager_execution_id: int | None = None
) -> None:
    if (
        task_id == 0
        and dispatch.execution_environment != "wegent"
        and device_manager_execution_id is not None
        and device_manager_execution_id == dispatch.id
    ):
        return
    if task_id is None or task_id != dispatch.optional_backend_task_id:
        raise HTTPException(403, "Task does not own this collaboration manager turn")


def managed_turn_scope(
    db: Session,
    dispatch: LoopItemExecution,
    task_id: int | None,
    subtask_id: int | None,
) -> tuple[bool, str]:
    """Read the exact manager assistant while the Issue and dispatch are locked."""
    from app.stores.tasks import subtask_store, task_store

    require_machine_task_scope(task_id, dispatch)
    owner = dispatch.executor_owner_user_id
    task = task_store.get_by_id_for_update(db, task_id=task_id, owner_user_id=owner)
    assistant = (
        subtask_store.get_by_id_and_role(
            db, subtask_id=subtask_id, role=SubtaskRole.ASSISTANT, owner_user_id=owner
        )
        if subtask_id is not None
        else None
    )
    labels = (
        ((task.json or {}).get("metadata") or {}).get("labels") or {} if task else {}
    )
    if (
        assistant is None
        or assistant.task_id != task_id
        or str(labels.get("projectRobotExecutionId")) != str(dispatch.id)
    ):
        raise HTTPException(403, "Assistant does not belong to this manager Task")
    first = str(labels.get("projectAutomationSubtaskId") or "")
    current = str(labels.get("projectAutomationManagerSubtaskId") or first)
    return (
        current == str(subtask_id)
        and assistant.status in {SubtaskStatus.PENDING, SubtaskStatus.RUNNING}
        and dispatch.status in {"claimed", "running"},
        first,
    )


def require_manager_turn(
    current: bool, subtask_id: int | None, receipt: dict | None = None
) -> None:
    """A closed assistant can only read its own existing receipt."""
    if not current and (
        not receipt or receipt.get("manager_runtime_task_id") != str(subtask_id)
    ):
        raise HTTPException(403, "Assistant does not own the current manager turn")


def coordination_activity(
    db: Session,
    item: LoopItem,
    dispatch_id: str,
    group: dict | None = None,
    *,
    for_update: bool = False,
) -> ProjectChatMessage | None:
    identity = json.dumps(
        [str(item.cloud_project_id), item.id, dispatch_id], separators=(",", ":")
    )
    message_id = hashlib.sha256(b"issue_coordination\0" + identity.encode()).hexdigest()
    query = db.query(ProjectChatMessage).filter_by(message_id=message_id)
    if for_update:
        query = query.populate_existing().with_for_update()
    activity = query.one_or_none()
    if activity is None and group is not None:
        # Coordination metadata is outside the public project timeline. The stable
        # key includes the project, Issue and assignment; all writers lock the Issue.
        activity = ProjectChatMessage(
            message_id=message_id,
            message_type="coordination",
            status="active",
            metadata_json={
                "group": jsonable_encoder(group),
                "round": 1,
                "protocol": 2,
                "issue_id": item.id,
                "project_id": str(item.cloud_project_id),
                "assignment_key": item.metadata_json[
                    "collaboration_group_assignment_key"
                ],
            },
        )
        db.add(activity)
        db.flush()
    return activity


def human_authority(
    db: Session, item: LoopItem, user_id: int, dispatch_id: str
) -> tuple[ProjectChatMessage, dict]:
    if current_dispatch_id(item) != dispatch_id:
        raise HTTPException(409, "Issue assignment has changed")
    group_id = str(item.metadata_json["collaboration_group"]["id"])
    current = collaboration_permission_service.require_project_group(
        db, item.cloud_project_id, group_id
    )
    live = (current.json or {}).get("spec") or {}
    root = coordination_activity(db, item, dispatch_id, {**live, "id": group_id})
    group = root.metadata_json["group"]
    for snapshot in (live, group):
        leader = snapshot.get("leader") or {}
        if leader.get("kind") != "human" or str(leader.get("id")) != str(user_id):
            raise HTTPException(
                403, "Only the assigned human leader can coordinate this Issue"
            )
    from app.services.loop_items.access import can_view_item, require_item_access

    access = require_item_access(db, item, user_id)
    if not can_view_item(db, access, item, user_id):
        raise HTTPException(404, "Issue not found")
    return root, group


def coordination_view(
    db: Session, item: LoopItem, user_id: int, can_execute: bool
) -> dict | None:
    dispatch_id = current_dispatch_id(item)
    if dispatch_id is None:
        return None
    root = coordination_activity(db, item, dispatch_id)
    if root is None:
        return None
    group = root.metadata_json["group"]
    leader = group["leader"]
    assignments = []
    waiting = False
    last_batch = root.metadata_json.get("last_batch")
    if last_batch:
        from app.services.collaboration_manager_activity import (
            assignment_state,
            terminal_assignment,
        )

        activity = db.query(ProjectChatMessage).filter_by(message_id=last_batch).one()
        for entry in activity.metadata_json["dispatch_assignments"]:
            state = assignment_state(db, item.cloud_project_id, item.id, entry)
            assignments.append(
                {
                    "assignmentId": entry["assignment_id"],
                    "assigneeType": entry["assignee_type"],
                    "assigneeId": str(
                        entry.get("assignee_id") or entry.get("human_user_id") or ""
                    ),
                    **(
                        {"executionId": entry["execution_id"]}
                        if entry.get("execution_id")
                        else {}
                    ),
                    **(
                        {"humanAssignmentId": entry["human_assignment_id"]}
                        if entry.get("human_assignment_id")
                        else {}
                    ),
                    "status": state,
                }
            )
            waiting |= not terminal_assignment(state)
    return {
        "waitingForMembers": waiting,
        "assignments": assignments,
        "dispatchId": dispatch_id,
        "roundId": str(root.metadata_json["round"]),
        "leader": leader,
        "members": group.get("members", []),
        "stages": group.get("stages", []),
        "canCoordinate": can_execute
        and not waiting
        and root.status == "active"
        and leader.get("kind") == "human"
        and str(leader.get("id")) == str(user_id),
    }


def require_open_round(
    db: Session, root: ProjectChatMessage, item: LoopItem, round_id: str | None
) -> None:
    if root.status != "active" or str(root.metadata_json["round"]) != round_id:
        raise HTTPException(409, "Collaboration round is no longer open")
    require_finished_batch(db, root, item)


def _is_current_manager_reply(
    db: Session, activity: ProjectChatMessage, dispatch: LoopItemExecution, turn: str
) -> bool:
    """A device reply has a queue execution ID and an admitted Issue comment."""
    from app.services.loop_item_executions.runtime_identity import (
        execution_runtime_turn_id,
    )

    suffix = re.search(r"-execution-([1-9][0-9]{0,18})\Z", turn)
    if not suffix or (execution_id := int(suffix[1])) >= 2**63:
        return False
    reply = db.get(LoopItemExecution, execution_id)
    if (
        reply is None
        or reply.cloud_project_id != activity.project_id
        or reply.loop_item_id != activity.task_id
        or reply.agent_id != activity.agent_id
        or reply.executor_owner_user_id != dispatch.executor_owner_user_id
        or reply.status not in {"claimed", "running"}
        or execution_runtime_turn_id(reply) != turn
    ):
        return False
    origin = reply.runtime_origin_context
    if (
        origin.get("dispatch_role") != "manager"
        or origin.get("collaboration_dispatch_execution_id") != dispatch.id
        or origin.get("dispatch_id") != activity.metadata_json["dispatch_id"]
        or not origin.get("comment_trigger_message_id")
    ):
        return False
    return (
        db.query(ProjectChatMessage.id)
        .filter_by(
            project_id=activity.project_id,
            task_id=activity.task_id,
            message_id=origin["comment_trigger_message_id"],
            sender_type="user",
        )
        .filter(ProjectChatMessage.id > activity.id)
        .scalar()
        is not None
    )


def require_finished_batch(
    db: Session,
    root: ProjectChatMessage,
    item: LoopItem,
    device_turn: str | None = None,
    dispatch: LoopItemExecution | None = None,
) -> None:
    last_batch = root.metadata_json.get("last_batch")
    if last_batch:
        from app.services.collaboration_manager_activity import _round_finished

        activity = db.query(ProjectChatMessage).filter_by(message_id=last_batch).one()
        if device_turn:
            # The Executor resumes the same session with a turn keyed by the finished round.
            if manager_round_turn(activity) != device_turn and not (
                dispatch
                and _is_current_manager_reply(db, activity, dispatch, device_turn)
            ):
                raise HTTPException(
                    409, "Manager turn does not follow the current round"
                )
        if not _round_finished(
            db,
            item.cloud_project_id,
            item.id,
            activity.metadata_json["dispatch_assignments"],
        ):
            raise HTTPException(409, "Assigned work is still pending")


def require_manager_reply(
    db: Session, dispatch: LoopItemExecution, execution_id: int
) -> LoopItemExecution:
    """Authorize an admitted manager comment, independently of its device owner."""
    from app.services.collaboration_revocation import execution_authorized
    from app.services.device.identity import same_owned_device

    reply = db.get(
        LoopItemExecution, execution_id, populate_existing=True, with_for_update=True
    )
    if not reply:
        raise HTTPException(403, "Manager reply is unavailable")
    origin = reply.runtime_origin_context
    trigger = origin.get("comment_trigger_message_id")
    if (
        reply.cloud_project_id != dispatch.cloud_project_id
        or reply.loop_item_id != dispatch.loop_item_id
        or reply.agent_id != dispatch.runtime_origin_context.get("manager_agent_id")
        or reply.executor_owner_user_id != dispatch.executor_owner_user_id
        or not reply.runtime_device_id
        or not dispatch.runtime_device_id
        or not same_owned_device(
            db,
            user_id=dispatch.executor_owner_user_id,
            left_device_id=dispatch.runtime_device_id,
            right_device_id=reply.runtime_device_id,
        )
        or origin.get("dispatch_role") != "manager"
        or origin.get("collaboration_dispatch_execution_id") != dispatch.id
        or origin.get("dispatch_id")
        != dispatch.runtime_origin_context.get("dispatch_id")
        or not trigger
        or reply.execution_scope != f"comment:{trigger}"
        or origin.get("comment_user_id") != reply.assigner_user_id
        or not reply.runtime_task_id
        or origin.get("comment_continue_task_id") != reply.runtime_task_id
        or not execution_authorized(db, reply)
    ):
        raise HTTPException(403, "Manager reply is not authorized for this dispatch")
    return reply


def authorize_manager_turn(
    db: Session,
    root: ProjectChatMessage | None,
    item: LoopItem,
    dispatch: LoopItemExecution,
    *,
    user_id: int,
    task_id: int | None,
    subtask_id: int | None,
    device_execution_id: int | None,
    runtime_task: str | None,
    turn: str | None,
    batch_receipt: ProjectChatMessage | None = None,
) -> ProjectChatMessage | None:
    """Return the signed source batch only for an automatic reply handoff."""
    from app.models.delivery import loop_datetime_is_unset
    from app.services.loop_item_executions.runtime_identity import (
        execution_runtime_turn_id,
    )

    server = dispatch.runtime_origin_context.get("dispatch_protocol_version") == 2
    active_reply = (
        root.metadata_json.get("manager_reply_execution_id") if root else None
    )
    if not (
        server
        and root
        and task_id == 0
        and dispatch.execution_environment != "wegent"
        and device_execution_id
        and device_execution_id != dispatch.id
    ):
        if task_id is not None or dispatch.execution_environment == "wegent":
            require_machine_task_scope(task_id, dispatch, device_execution_id)
        if server and (dispatch.executor_owner_user_id != user_id or active_reply):
            raise HTTPException(
                403, "Collaboration manager execution is owned by another user"
            )
        return

    reply = require_manager_reply(db, dispatch, device_execution_id)
    if user_id != reply.assigner_user_id or runtime_task != reply.runtime_task_id:
        raise HTTPException(403, "Manager reply identity does not match")
    if subtask_id:
        # The device owner refreshes profiles for exactly one finished round.
        batch = db.get(
            ProjectChatMessage, subtask_id, populate_existing=True, with_for_update=True
        )
        # A successful submission advances last_batch. A retry may read only
        # its own locked receipt, never write through a superseded callback.
        replay = (
            batch_receipt is not None
            and batch_receipt.metadata_json.get("manager_batch_id") == subtask_id
            and batch_receipt.metadata_json.get("manager_reply_execution_id")
            == reply.id
            and batch_receipt.project_id == dispatch.cloud_project_id
            and batch_receipt.task_id == item.id
            and batch_receipt.agent_id == reply.agent_id
            and batch_receipt.status == "completed"
        )
        current = batch and batch.message_id == root.metadata_json.get("last_batch")
        decision_replay = (
            root.status == "completed"
            and (root.metadata_json.get("final_decision") or {}).get("manager_batch_id")
            == subtask_id
        )
        if (
            active_reply != reply.id
            or not (
                replay or (current and (root.status == "active" or decision_replay))
            )
            or reply.status not in {"claimed", "running", "completed"}
            or not batch
            or batch.project_id != dispatch.cloud_project_id
            or batch.task_id != item.id
            or batch.agent_id != reply.agent_id
            or batch.metadata_json.get("dispatch_id")
            != dispatch.runtime_origin_context.get("dispatch_id")
            or batch.metadata_json.get("manager_reply_execution_id") != reply.id
            or not turn
            or turn != manager_round_turn(batch)
        ):
            raise HTTPException(403, "Manager round is no longer current")
        return batch
    if reply.status not in {"claimed", "running"} or turn != execution_runtime_turn_id(
        reply
    ):
        raise HTTPException(403, "Manager reply turn is not active")
    trigger = (
        db.query(ProjectChatMessage)
        .filter_by(
            project_id=dispatch.cloud_project_id,
            task_id=item.id,
            message_id=reply.runtime_origin_context["comment_trigger_message_id"],
            sender_type="user",
            sender_id=str(user_id),
        )
        .filter(loop_datetime_is_unset(ProjectChatMessage.deleted_at))
        .one_or_none()
    )
    if not trigger or trigger.id <= root.id:
        raise HTTPException(403, "Manager reply has no current user comment")
    metadata = dict(root.metadata_json)
    if active_reply == reply.id:
        return
    if trigger.id <= metadata.get("manager_reply_comment_id", 0):
        raise HTTPException(409, "Manager reply has been superseded")
    if root.status != "active":
        final = metadata.get("final_decision") or {}
        if (
            root.status != "completed"
            or dispatch.status != "completed"
            or dispatch.termination_reason != "manager_status_decision"
            or item.status != "in_review"
            or final.get("response", {}).get("item", {}).get("status") != "in_review"
            or (
                trigger.id <= final["comment_id"]
                if final.get("comment_id")
                else trigger.created_at <= root.updated_at
            )
        ):
            raise HTTPException(409, "Collaboration dispatch already finished")
        metadata.pop("final_decision")
        root.status = "active"
    metadata.pop("progress_decision", None)
    root.metadata_json = {
        **metadata,
        "manager_reply_execution_id": reply.id,
        "manager_reply_comment_id": trigger.id,
    }


def manager_round_turn(activity: ProjectChatMessage) -> str:
    metadata = activity.metadata_json
    identity = json.dumps(
        [metadata["dispatch_id"], metadata["coordination_round_id"]],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(identity.encode()).hexdigest()
