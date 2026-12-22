# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cancellation for Responses tasks."""

import logging
from datetime import datetime
from typing import Any, Dict

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.api.endpoints import wework_api
from app.api.router import standalone_route
from app.core import security
from app.core.config import settings
from app.core.rate_limit import get_limiter
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.models.user import User
from app.schemas.kind import Task
from app.schemas.openapi_response import ResponseError, ResponseObject
from app.schemas.wework_api import WeworkResponseObject, is_wework_response_id
from app.services.adapters.task_kinds import task_kinds_service
from app.services.openapi.helpers import wegent_status_to_openai_status
from app.services.openapi.output_builder import (
    build_response_output,
    extract_pending_user_input_state,
)
from app.stores.tasks import subtask_store, task_access_store, task_store
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)
router = APIRouter()
limiter = get_limiter()


def _task_to_response_object(
    task_dict: Dict[str, Any],
    model_string: str,
    subtasks: list = None,
    previous_response_id: str = None,
    omit_mcp_binary_output: bool = False,
) -> ResponseObject:
    """Convert task dictionary to ResponseObject."""
    task_id = task_dict.get("id")
    wegent_status = task_dict.get("status", "PENDING")
    created_at = task_dict.get("created_at")

    # Convert datetime to unix timestamp
    if isinstance(created_at, datetime):
        created_at_unix = int(created_at.timestamp())
    else:
        created_at_unix = int(datetime.now().timestamp())

    output = []
    if subtasks:
        output = build_response_output(
            subtasks,
            omit_mcp_binary_output=omit_mcp_binary_output,
        )
    pending_user_input, pending_user_input_payload = extract_pending_user_input_state(
        _latest_assistant_subtask(subtasks or [])
    )

    # Build error if failed
    error = None
    error_message = task_dict.get("error_message")
    if wegent_status == "FAILED" and error_message:
        error = ResponseError(code="task_failed", message=error_message)

    return ResponseObject(
        id=f"resp_{task_id}",
        created_at=created_at_unix,
        status=wegent_status_to_openai_status(wegent_status),
        error=error,
        model=model_string,
        output=output,
        pending_user_input=pending_user_input or None,
        pending_user_input_payload=pending_user_input_payload,
        previous_response_id=previous_response_id,
    )


def _latest_assistant_subtask(subtasks: list[Subtask]) -> list[Subtask]:
    for subtask in reversed(subtasks or []):
        if subtask.role == SubtaskRole.ASSISTANT:
            return [subtask]
    return []


# @standalone_route(
#     router.post(
#         "/{response_id}/cancel", response_model=WeworkResponseObject | ResponseObject
#     )
# )
@limiter.limit(settings.RATE_LIMIT_CANCEL_RESPONSE)
@trace_async(span_name="openapi.cancel_response", tracer_name="backend.openapi")
async def cancel_response(
    request: Request,
    response_id: str,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user_flexible),
):
    """
    Cancel a running response.

    For Chat Shell type tasks (source="chat_shell"), this will stop the model request
    and save partial content to the subtask result.

    For other task types (Executor-based), this will call the executor_manager to cancel.

    Args:
        response_id: Response ID in format "resp_{task_id}"

    Returns:
        ResponseObject with status 'cancelled' or current status
    """
    if is_wework_response_id(response_id):
        user = wework_api.current_api_user(request, db)
        return await wework_api.cancel_response(response_id, db, user)

    from app.services.chat.storage import session_manager

    # Extract task_id from response_id
    if not response_id.startswith("resp_"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid response_id format: '{response_id}'",
        )

    try:
        task_id = int(response_id[5:])
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid response_id format: '{response_id}'",
        )

    # Get task to check if it's a Chat Shell type
    task_kind = task_store.get_task_by_states(
        db,
        task_id=task_id,
        states=[TaskResource.STATE_ACTIVE],
        owner_user_id=current_user.id,
    )
    if not task_kind:
        member_task = task_store.get_task_by_states(
            db,
            task_id=task_id,
            states=[TaskResource.STATE_ACTIVE],
        )
        if member_task and task_access_store.is_member(
            db,
            task_id=task_id,
            user_id=current_user.id,
        ):
            task_kind = member_task

    if not task_kind:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Response '{response_id}' not found",
        )

    # Check if this is a Chat Shell task (source="chat_shell")
    task_crd = Task.model_validate(task_kind.json)
    source_label = (
        task_crd.metadata.labels.get("source") if task_crd.metadata.labels else None
    )
    is_chat_shell = source_label == "chat_shell"

    device_id = (task_crd.spec.device_id or "").strip()
    logger.info(
        f"[CANCEL] task_id={task_id}, source={source_label}, "
        f"is_chat_shell={is_chat_shell}, device_id={device_id or None}"
    )

    if device_id:
        # Responses API tasks use source=chat_shell even when their immutable
        # placement is a traditional device. Let the cancel service route by
        # that placement before taking the Chat Shell stream branch below.
        try:
            await task_kinds_service.cancel_task(
                db=db,
                task_id=task_id,
                user_id=current_user.id,
                background_task_runner=background_tasks.add_task,
            )
        except HTTPException as e:
            if e.status_code == 404:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Response '{response_id}' not found",
                )
            raise
    elif is_chat_shell:
        # For Chat Shell tasks, use session_manager to cancel the stream
        # Find running assistant subtask
        running_subtask = subtask_store.get_latest_assistant_for_user_by_statuses(
            db,
            task_id=task_id,
            user_id=current_user.id,
            statuses=[SubtaskStatus.PENDING, SubtaskStatus.RUNNING],
        )

        if running_subtask:
            logger.info(
                f"[CANCEL] Found running subtask: id={running_subtask.id}, status={running_subtask.status}"
            )

            # Get partial content from Redis before cancelling
            partial_content = await session_manager.get_streaming_content(
                running_subtask.id
            )
            logger.info(
                f"[CANCEL] Got partial content from Redis: length={len(partial_content) if partial_content else 0}"
            )

            # Match terminal persistence's lock order. A completion that won
            # while Redis was being read must keep its committed result.
            db.expire(task_kind)
            task_store.get_by_id_for_update(db, task_id=task_id)
            running_subtask_id = running_subtask.id
            db.expire(running_subtask)
            running_subtask = subtask_store.get_basic_by_id_for_update(
                db, subtask_id=running_subtask_id
            )
            if not running_subtask or running_subtask.status not in (
                SubtaskStatus.PENDING,
                SubtaskStatus.RUNNING,
            ):
                db.rollback()
            else:
                coordinator = session_manager.response_cancel
                intent = coordinator.prepare(running_subtask_id)
                try:
                    task_crd = Task.model_validate(task_kind.json)
                    # Update subtask status to COMPLETED with partial content
                    subtask_store.update_fields(
                        db,
                        subtask=running_subtask,
                        status=SubtaskStatus.COMPLETED,
                        progress=100,
                        completed_at=datetime.now(),
                        result={"value": partial_content or ""},
                    )

                    # Update task status to COMPLETED
                    if task_crd.status:
                        task_crd.status.status = "COMPLETED"
                        task_crd.status.errorMessage = ""
                        task_crd.status.updatedAt = datetime.now()
                        task_crd.status.completedAt = datetime.now()
                        task_crd.status.result = {"value": partial_content or ""}

                    from app.services.chat.storage.db import settle_pipeline_handoff

                    document = task_crd.model_dump(mode="json")
                    settle_pipeline_handoff(document, running_subtask_id)
                    task_store.update_json(db, task=task_kind, payload=document)

                    db.commit()
                except BaseException:
                    try:
                        db.rollback()
                    finally:
                        if intent is not None:
                            await coordinator.abort(running_subtask_id, intent)
                    raise
                # Cleanup can already have observed this committed winner.
                await session_manager.finish_response_cancel(running_subtask_id, intent)
                db.refresh(task_kind)
                db.refresh(running_subtask)

                logger.info(
                    f"[CANCEL] Chat Shell task cancelled: task_id={task_id}, subtask_id={running_subtask.id}"
                )
        else:
            logger.info(f"[CANCEL] No running subtask found for task {task_id}")
    else:
        # For Executor-based tasks, use the existing cancel service
        try:
            await task_kinds_service.cancel_task(
                db=db,
                task_id=task_id,
                user_id=current_user.id,
                background_task_runner=background_tasks.add_task,
            )
        except HTTPException as e:
            if e.status_code == 404:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Response '{response_id}' not found",
                )
            raise

    # Get updated task data for response
    try:
        task_dict = task_kinds_service.get_task_by_id(
            db, task_id=task_id, user_id=current_user.id
        )
    except HTTPException:
        # If task not found after cancel, return minimal response
        return ResponseObject(
            id=response_id,
            created_at=int(datetime.now().timestamp()),
            status="cancelled",
            model="unknown",
            output=[],
        )

    # Get subtasks for output (to include partial content)
    subtasks = subtask_store.list_by_task_for_user_ordered(
        db,
        task_id=task_id,
        user_id=current_user.id,
    )

    # Reconstruct model string
    model_string = "unknown"
    omit_mcp_binary_output = False
    if task_kind and task_kind.json:
        task_crd = Task.model_validate(task_kind.json)
        team_name = task_crd.spec.teamRef.name
        team_namespace = task_crd.spec.teamRef.namespace
        labels = task_crd.metadata.labels or {}
        model_id = labels.get("modelId")
        omit_mcp_binary_output = labels.get("omitMcpBinaryOutput") == "true"
        if model_id:
            model_string = f"{team_namespace}#{team_name}#{model_id}"
        else:
            model_string = f"{team_namespace}#{team_name}"

    return _task_to_response_object(
        task_dict,
        model_string,
        subtasks=subtasks,
        omit_mcp_binary_output=omit_mcp_binary_output,
    )
