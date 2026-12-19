# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Local runtime-task Responses API event forwarding."""

import asyncio
import logging
import uuid
from typing import Any, Callable, Optional

from app.api.ws.events import ServerEvents
from app.core.constants import get_wework_user_room
from app.core.socketio import get_sio
from app.services.channels.callback import (
    forward_event_to_channel_callbacks,
    get_callback_registry,
    runtime_local_task_callback_key,
)
from app.services.execution.response_parser import ResponsesAPIEventParser
from shared.models import EventType, ExecutionEvent
from shared.models.blocks import BlockStatus, create_tool_block
from shared.models.responses_api import ResponsesAPIStreamEvents

logger = logging.getLogger(__name__)

MAX_RUNTIME_SUBTASK_ID = 2_147_483_647

RUNTIME_TERMINAL_EVENT_TYPES = {
    ResponsesAPIStreamEvents.RESPONSE_COMPLETED.value: EventType.DONE,
    ResponsesAPIStreamEvents.RESPONSE_FAILED.value: EventType.ERROR,
    ResponsesAPIStreamEvents.RESPONSE_INCOMPLETE.value: EventType.CANCELLED,
    ResponsesAPIStreamEvents.ERROR.value: EventType.ERROR,
}
RUNTIME_VALUE_ORIGINS = {"final", "process_fallback", "empty"}


def is_runtime_terminal_event_type(event_type: str) -> bool:
    """Return whether a native Runtime event can settle a task turn."""

    return event_type in RUNTIME_TERMINAL_EVENT_TYPES


class LocalTaskResponsesHandler:
    """Translate local-task Responses API events into chat/channel events."""

    def __init__(self, event_parser: ResponsesAPIEventParser):
        self._event_parser = event_parser

    async def handle(
        self,
        *,
        user_id: int,
        device_id: str,
        event_type: str,
        data: dict,
        event_data: dict,
        message_id: Optional[int],
        get_lock: Callable[[int], asyncio.Lock],
        cleanup_lock: Callable[[int], None],
    ) -> dict:
        local_task_id = str(data["local_task_id"]).strip()
        subtask_id = runtime_subtask_id(data, device_id, local_task_id)
        lock = get_lock(subtask_id)
        is_terminal = False

        try:
            async with lock:
                source = (
                    data.get("source") if isinstance(data.get("source"), dict) else None
                )
                await emit_response_api_event(
                    event_name=event_type,
                    payload=local_task_response_payload(
                        data=data,
                        device_id=device_id,
                        local_task_id=local_task_id,
                        subtask_id=subtask_id,
                        message_id=message_id,
                    ),
                    room=get_wework_user_room(user_id),
                )
                event = self.execution_event(
                    event_type=event_type,
                    event_data=event_data,
                    subtask_id=subtask_id,
                    message_id=message_id,
                )
                if event is None:
                    return {"success": True}

                await self.emit_execution_event(
                    user_id=user_id,
                    device_id=device_id,
                    local_task_id=local_task_id,
                    runtime=data.get("runtime"),
                    event=event,
                )
                await self.forward_channel_callbacks(
                    device_id=device_id,
                    local_task_id=local_task_id,
                    source=source,
                    event=event,
                )
                is_terminal = is_terminal_event(event)

            if is_terminal:
                cleanup_lock(subtask_id)
            return {"success": True}

        except Exception as exc:
            logger.exception(
                "[Device WS] Error handling local-task Responses API event: "
                "type=%s, subtask_id=%s, error=%s",
                event_type,
                subtask_id,
                exc,
            )
            cleanup_lock(subtask_id)
            return {"error": str(exc)}

    def execution_event(
        self,
        *,
        event_type: str,
        event_data: dict,
        subtask_id: int,
        message_id: Optional[int],
    ) -> Optional[ExecutionEvent]:
        if event_type == ResponsesAPIStreamEvents.RESPONSE_CREATED.value:
            return ExecutionEvent(
                type=EventType.START.value,
                task_id=0,
                subtask_id=subtask_id,
                data={"shell_type": event_data.get("shell_type") or "Codex"},
                message_id=message_id,
            )
        return self._event_parser.parse(
            task_id=0,
            subtask_id=subtask_id,
            message_id=message_id,
            event_type=event_type,
            data=event_data,
        )

    async def emit_execution_event(
        self,
        *,
        user_id: int,
        device_id: str,
        local_task_id: str,
        runtime: Any,
        event: ExecutionEvent,
    ) -> None:
        base_payload = local_task_chat_payload(
            device_id=device_id,
            local_task_id=local_task_id,
            runtime=runtime,
            event=event,
        )
        event_type = (
            event.type.value if isinstance(event.type, EventType) else event.type
        )

        if event_type == EventType.START.value:
            await emit_local_task_chat_event(
                user_id,
                ServerEvents.CHAT_START,
                {
                    **base_payload,
                    "shell_type": (event.data or {}).get("shell_type") or "Codex",
                },
            )
            return

        if event_type == EventType.CHUNK.value:
            payload = {
                **base_payload,
                "content": event.content or "",
                "offset": event.offset,
            }
            if event.result is not None:
                payload["result"] = event.result
            if event.data:
                if event.data.get("block_id") is not None:
                    payload["block_id"] = event.data.get("block_id")
                if event.data.get("block_offset") is not None:
                    payload["block_offset"] = event.data.get("block_offset")
            await emit_local_task_chat_event(user_id, ServerEvents.CHAT_CHUNK, payload)
            return

        if event_type == EventType.THINKING.value:
            await emit_local_task_chat_event(
                user_id,
                ServerEvents.CHAT_CHUNK,
                {
                    **base_payload,
                    "content": "",
                    "offset": event.offset,
                    "result": {"reasoning_chunk": event.content or ""},
                },
            )
            return

        if event_type == EventType.DONE.value:
            await emit_local_task_chat_event(
                user_id,
                ServerEvents.CHAT_DONE,
                {
                    **base_payload,
                    "offset": event.offset,
                    "result": event.result or {},
                },
            )
            return

        if event_type == EventType.ERROR.value:
            payload = {
                **base_payload,
                "error": event.error or "Unknown error",
            }
            if event.error_code is not None:
                payload["type"] = event.error_code
            await emit_local_task_chat_event(user_id, ServerEvents.CHAT_ERROR, payload)
            return

        if event_type == EventType.CANCELLED.value:
            await emit_local_task_chat_event(
                user_id,
                ServerEvents.CHAT_CANCELLED,
                base_payload,
            )
            return

        if event_type == EventType.TOOL_START.value:
            await emit_local_task_chat_event(
                user_id,
                ServerEvents.CHAT_BLOCK_CREATED,
                {
                    **base_payload,
                    "block": local_task_tool_block(event),
                },
            )
            return

        if event_type in (
            EventType.TOOL_ARGUMENT_DELTA.value,
            EventType.TOOL_ARGUMENT_DONE.value,
            EventType.TOOL_RESULT.value,
        ):
            payload = local_task_tool_update_payload(base_payload, event)
            if payload is not None:
                await emit_local_task_chat_event(
                    user_id,
                    ServerEvents.CHAT_BLOCK_UPDATED,
                    payload,
                )
            return

        if event_type == EventType.BLOCK_CREATED.value:
            block = event.data.get("block") if event.data else None
            if isinstance(block, dict):
                await emit_local_task_chat_event(
                    user_id,
                    ServerEvents.CHAT_BLOCK_CREATED,
                    {**base_payload, "block": block},
                )
            return

        if event_type == EventType.BLOCK_UPDATED.value:
            block_id = event.data.get("block_id") if event.data else None
            updates = event.data.get("updates") if event.data else None
            if block_id and isinstance(updates, dict):
                await emit_local_task_chat_event(
                    user_id,
                    ServerEvents.CHAT_BLOCK_UPDATED,
                    {
                        **base_payload,
                        "block_id": str(block_id),
                        **updates,
                    },
                )

    async def forward_runtime_event_to_channels(
        self,
        *,
        device_id: str,
        payload: dict[str, Any],
    ) -> list[dict[str, str]]:
        """Bridge a relay-style runtime event envelope onto IM channel callbacks.

        The native runtime relays its Responses API stream as `runtime:event`
        envelopes with camelCase keys, so IM-originated turns would otherwise
        never reach the channel emitter that is awaiting them.
        """

        sources = {}
        guided_sources = payload.get("standInGuidanceSources")
        candidates = guided_sources.values() if isinstance(guided_sources, dict) else ()
        for source in (payload.get("source"), *candidates):
            if isinstance(source, dict) and source.get("source") == "im":
                callback = source.get("callback_id")
                if callback is None or isinstance(callback, str):
                    sources[callback] = source
        if not sources:
            return []

        local_task_id = str(payload.get("taskId") or "").strip()
        event_type = str(payload.get("event_type") or "").strip()
        if not local_task_id or not event_type:
            return []

        event_data = payload.get("data")
        event_data = event_data if isinstance(event_data, dict) else {}
        subtask_id = runtime_subtask_id(payload, device_id, local_task_id)
        event = runtime_terminal_event(
            event_type=event_type,
            event_data=event_data,
            subtask_id=subtask_id,
        ) or self.execution_event(
            event_type=event_type,
            event_data=event_data,
            subtask_id=subtask_id,
            message_id=None,
        )
        if event is None:
            return []

        receipts = []
        for source in sources.values():
            sent = await self.forward_channel_callbacks(
                device_id=device_id,
                local_task_id=local_task_id,
                source=source,
                event=event,
            )
            if sent and source.get("stand_in") is True and source.get("callback_id"):
                receipts.append(
                    {"channel": source["channel_type"], "id": source["callback_id"]}
                )
        return receipts

    async def forward_channel_callbacks(
        self,
        *,
        device_id: str,
        local_task_id: str,
        source: Optional[dict[str, Any]],
        event: ExecutionEvent,
    ) -> bool:
        if not source or source.get("source") != "im":
            return False

        callback_key = runtime_local_task_callback_key(
            device_id, local_task_id, source.get("callback_id")
        )
        service = get_callback_registry().get_service_by_name(
            source.get("channel_type", "")
        )
        if service and not await service.accepts_runtime_source(callback_key, source):
            logger.info("Skipping stale IM runtime event: task=%s", callback_key)
            return False
        if is_terminal_event(event):
            return await get_callback_registry().handle_task_completed(
                task_id=callback_key,
                subtask_id=event.subtask_id,
                status=local_task_terminal_status(event),
                result=event.result,
                error=event.error,
            )

        await forward_event_to_channel_callbacks(
            task_id=callback_key,
            subtask_id=event.subtask_id,
            event=event,
            source="Device WS local task",
        )
        return False


def local_task_chat_payload(
    *,
    device_id: str,
    local_task_id: str,
    runtime: Any,
    event: ExecutionEvent,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "subtask_id": event.subtask_id,
        "device_id": device_id,
        "local_task_id": local_task_id,
        "runtime": runtime,
    }
    if event.message_id is not None:
        payload["message_id"] = event.message_id
    return payload


def local_task_tool_block(event: ExecutionEvent) -> dict[str, Any]:
    block = create_tool_block(
        tool_use_id=event.tool_use_id or "",
        tool_name=event.tool_name or "",
        tool_input=event.tool_input or {},
        display_name=(event.data or {}).get("display_name"),
    )
    if event.data:
        if event.data.get("tool_protocol"):
            block["tool_protocol"] = event.data.get("tool_protocol")
        if event.data.get("server_label"):
            block["server_label"] = event.data.get("server_label")
        if event.data.get("argument_status") == "streaming":
            block["status"] = "generating_arguments"
            block["argument_status"] = "streaming"
    return block


def local_task_tool_update_payload(
    base_payload: dict[str, Any],
    event: ExecutionEvent,
) -> Optional[dict[str, Any]]:
    if not event.tool_use_id:
        return None
    payload: dict[str, Any] = {
        **base_payload,
        "block_id": event.tool_use_id,
    }
    event_type = event.type.value if isinstance(event.type, EventType) else event.type
    if event.tool_input is not None:
        payload["tool_input"] = event.tool_input
    if event_type == EventType.TOOL_ARGUMENT_DELTA.value:
        payload["status"] = "generating_arguments"
        return payload
    if event_type == EventType.TOOL_ARGUMENT_DONE.value:
        payload["status"] = BlockStatus.PENDING.value
        return payload
    if event_type == EventType.TOOL_RESULT.value:
        payload["status"] = (
            BlockStatus.ERROR.value
            if (event.data or {}).get("status") in ("error", "failed")
            else BlockStatus.DONE.value
        )
        if event.tool_output is not None:
            payload["tool_output"] = event.tool_output
        return payload
    return None


def runtime_terminal_event(
    *,
    event_type: str,
    event_data: dict,
    subtask_id: int,
) -> Optional[ExecutionEvent]:
    """Translate a native runtime terminal event into an ``ExecutionEvent``.

    The runtime reports its final answer as ``data.value`` and its failures as
    ``data.error.message``, instead of the OpenAI Responses API response object
    the shared parser reads.
    """

    internal_type = RUNTIME_TERMINAL_EVENT_TYPES.get(event_type)
    if internal_type is None:
        return None
    if internal_type is EventType.DONE and "value" not in event_data:
        return None
    if event_type == ResponsesAPIStreamEvents.ERROR.value:
        return None
    error = event_data.get("error")
    if internal_type is EventType.DONE:
        result = {"value": event_data.get("value") or ""}
        value_origin = event_data.get("valueOrigin")
        if value_origin in RUNTIME_VALUE_ORIGINS:
            result["value_origin"] = value_origin
        for field_name in ("stop_reason", "silent_exit", "silent_exit_reason"):
            if field_name in event_data:
                result[field_name] = event_data[field_name]
        return ExecutionEvent(
            type=internal_type.value,
            subtask_id=subtask_id,
            result=result,
        )
    if not isinstance(error, dict):
        response = event_data.get("response")
        if isinstance(response, dict):
            error = response.get("error")
    return ExecutionEvent(
        type=internal_type.value,
        subtask_id=subtask_id,
        error=error.get("message") if isinstance(error, dict) else None,
    )


def local_task_terminal_status(event: ExecutionEvent) -> str:
    event_type = event.type.value if isinstance(event.type, EventType) else event.type
    if event_type == EventType.ERROR.value:
        return "FAILED"
    if event_type == EventType.CANCELLED.value:
        return "CANCELLED"
    return "COMPLETED"


def is_terminal_event(event: ExecutionEvent) -> bool:
    event_type = event.type.value if isinstance(event.type, EventType) else event.type
    return event_type in (
        EventType.DONE.value,
        EventType.ERROR.value,
        EventType.CANCELLED.value,
    )


async def emit_local_task_chat_event(
    user_id: int,
    event_name: str,
    payload: dict[str, Any],
) -> None:
    await get_sio().emit(
        event_name,
        payload,
        room=f"user:{user_id}",
        namespace="/chat",
    )


async def emit_response_api_event(
    *,
    event_name: str,
    payload: dict[str, Any],
    room: str,
) -> None:
    await get_sio().emit(
        event_name,
        payload,
        room=room,
        namespace="/chat",
    )


def local_task_response_payload(
    *,
    data: dict,
    device_id: str,
    local_task_id: str,
    subtask_id: int,
    message_id: Optional[int],
) -> dict[str, Any]:
    payload = dict(data)
    payload["task_id"] = payload.get("task_id") if payload.get("task_id") else 0
    payload["subtask_id"] = subtask_id
    payload["device_id"] = device_id
    payload["local_task_id"] = local_task_id
    if message_id is not None:
        payload["message_id"] = message_id
    return payload


def runtime_subtask_id(data: dict, device_id: str, local_task_id: str) -> int:
    value = data.get("subtask_id")
    if isinstance(value, int) and value > 0:
        return value
    runtime_key = f"{device_id}:{local_task_id}"
    return (
        uuid.uuid5(uuid.NAMESPACE_URL, runtime_key).int % (MAX_RUNTIME_SUBTASK_ID - 1)
    ) + 1
