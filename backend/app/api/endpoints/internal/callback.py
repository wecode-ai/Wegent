# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Unified callback API for execution events.

This module provides a unified callback endpoint for receiving execution events
from different sources (executor_manager, device, etc.) and forwarding them
to the frontend via WebSocket.

All callback events use OpenAI Responses API format for consistency with SSE mode.
The ResponsesAPIEventParser is used to parse events into ExecutionEvent format.

For terminal events (DONE, ERROR, CANCELLED), StatusUpdatingEmitter handles:
1. Database status updates
2. Publishing TaskCompletedEvent for unified handling by SubscriptionTaskCompletionHandler
"""

import json
import logging
from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.core.async_utils import run_in_threadpool_with_cleanup
from app.core.cache import cache_manager
from app.db.session import SessionLocal
from app.models.task import TaskResource
from app.services.channels.callback import forward_event_to_channel_callbacks

# Import channel callback modules to ensure they register with
# ChannelCallbackRegistry in this worker process. Without these imports,
# the registry may be empty when /callback is handled by a different worker
# than the one that processed the original IM message.
from app.services.channels.dingtalk import callback as _dingtalk_cb  # noqa: F401
from app.services.channels.telegram import callback as _telegram_cb  # noqa: F401
from app.services.chat.storage import session_manager
from app.services.execution.emitters.status_updating import StatusUpdatingEmitter
from app.services.execution.emitters.websocket import WebSocketResultEmitter
from app.services.execution.response_parser import ResponsesAPIEventParser
from app.stores.tasks import subtask_store, task_store
from shared.models import EventType, ExecutionEvent

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/callback", tags=["execution-callback"])

# Shared event parser instance
_event_parser = ResponsesAPIEventParser()

_TASK_STATUS_EVENT_TYPES = {
    EventType.DONE.value,
    EventType.ERROR.value,
    EventType.CANCEL.value,
    EventType.CANCELLED.value,
}


_TERMINAL_STATUSES = {
    EventType.DONE.value: "COMPLETED",
    EventType.ERROR.value: "FAILED",
    EventType.CANCELLED.value: "CANCELLED",
    EventType.CANCEL.value: "CANCELLED",
}


def _restore_committed_callback(event: ExecutionEvent) -> bool:
    expected = _TERMINAL_STATUSES.get(event.type)
    if expected is None:
        return False
    with SessionLocal() as db:
        row = subtask_store.get_basic_by_id_for_update(db, subtask_id=event.subtask_id)
        if row is None or row.task_id != event.task_id or row.status.value != expected:
            return False
        event.result = row.result
        event.error = row.error_message
        if expected == "FAILED":
            event.error_code = (row.result or {}).get("error_type")
        return True


async def _publish_terminal_callback(event: ExecutionEvent) -> None:
    key = f"wegent:terminal-delivery:{event.task_id}:{event.subtask_id}:callback"
    async with cache_manager._client_context() as redis:
        await redis.eval(
            "if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end; "
            "redis.call('SET', KEYS[1], '1', 'EX', '604800'); "
            "local published = redis.pcall('PUBLISH', ARGV[1], ARGV[2]); "
            "if type(published) == 'table' and published.err then "
            "redis.call('DEL', KEYS[1]); return published end; return 1",
            1,
            key,
            f"callback:channel:{event.subtask_id}",
            json.dumps(event.to_dict()),
        )


async def _publish_callback(event: ExecutionEvent, stale: bool) -> bool:
    if event.type not in _TERMINAL_STATUSES:
        await session_manager.publish_callback_event(event.subtask_id, event)
        return True
    if stale:
        if await run_in_threadpool_with_cleanup(_restore_committed_callback, event):
            await _publish_terminal_callback(event)
        return False
    await _publish_terminal_callback(event)
    return True


def _get_task_status_user_id(task_id: int, event_type: str) -> Optional[int]:
    """Load task owner only for events that emit task-level status."""
    if event_type not in _TASK_STATUS_EVENT_TYPES:
        return None

    with SessionLocal() as db:
        task = task_store.get_task_by_states(
            db,
            task_id=task_id,
            states=[TaskResource.STATE_ACTIVE],
        )
        return task.user_id if task else None


class CallbackRequest(BaseModel):
    """Request model for execution callback.

    Uses OpenAI Responses API format for consistency with SSE mode.
    The event_type field corresponds to ResponsesAPIStreamEvents values.
    """

    # OpenAI Responses API format fields
    event_type: str = Field(
        ...,
        description="OpenAI Responses API event type (e.g., response.output_text.delta)",
    )
    task_id: int = Field(..., description="Task ID")
    subtask_id: int = Field(..., description="Subtask ID")
    message_id: Optional[int] = Field(None, description="Message ID for ordering")
    executor_name: Optional[str] = Field(None, description="Executor name")
    executor_namespace: Optional[str] = Field(None, description="Executor namespace")
    data: dict = Field(
        default_factory=dict,
        description="Event data in OpenAI Responses API format",
    )


class CallbackResponse(BaseModel):
    """Response model for execution callback."""

    status: str = "ok"
    message: Optional[str] = None


async def process_callback_event(
    request: CallbackRequest,
    task_user_cache: dict[int, Optional[int]],
) -> bool:
    """Process one inbound execution event; return whether it was published."""
    event = _event_parser.parse(
        task_id=request.task_id,
        subtask_id=request.subtask_id,
        message_id=request.message_id,
        event_type=request.event_type,
        data=request.data,
    )
    if event is None:
        return False

    # Load the task owner only for terminal events. The helper closes its
    # short-lived session before any async emit work starts.
    user_id = None
    if event.type in _TASK_STATUS_EVENT_TYPES:
        if request.task_id not in task_user_cache:
            task_user_cache[request.task_id] = _get_task_status_user_id(
                request.task_id,
                event.type,
            )
        user_id = task_user_cache[request.task_id]

    # StatusUpdatingEmitter owns database status updates and TaskCompletedEvent.
    ws_emitter = WebSocketResultEmitter(
        task_id=request.task_id,
        subtask_id=request.subtask_id,
        user_id=user_id,
    )
    emitter = StatusUpdatingEmitter(
        wrapped=ws_emitter,
        task_id=request.task_id,
        subtask_id=request.subtask_id,
        executor_name=request.executor_name,
        executor_namespace=request.executor_namespace,
    )
    await emitter.emit(event)
    await emitter.close()
    return await _publish_callback(event, emitter.terminal_transition_lost)


# @router.post("/batch", response_model=CallbackResponse)
async def handle_batch_callback(
    events: list[CallbackRequest],
) -> CallbackResponse:
    """Handle batch execution callbacks in OpenAI Responses API format."""
    logger.info(f"[Callback] Received batch of {len(events)} events")

    processed = 0
    skipped = 0
    errors = []
    task_user_cache: dict[int, Optional[int]] = {}

    for request in events:
        try:
            if await process_callback_event(request, task_user_cache):
                processed += 1
            else:
                skipped += 1
        except Exception as e:
            errors.append(
                f"Error processing event for subtask {request.subtask_id}: {str(e)}"
            )

    logger.info(
        f"[Callback] Batch processed: {processed}/{len(events)} events, "
        f"{skipped} skipped"
    )

    if errors:
        return CallbackResponse(
            status="partial",
            message=f"Processed {processed}/{len(events)} events. Errors: {'; '.join(errors[:5])}",
        )

    return CallbackResponse(
        status="ok",
        message=f"Processed {processed} events, {skipped} skipped",
    )
