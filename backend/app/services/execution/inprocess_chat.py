# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0


"""Package-mode Chat Shell execution and event transport."""

import asyncio
import logging
from contextlib import asynccontextmanager
from threading import Event, Lock
from time import monotonic
from typing import Optional

import app.stores.tasks as task_stores
from app.db.session import SessionLocal
from app.models.task import TaskResource
from shared.models import ExecutionRequest

from .emitters import ResultEmitter
from .response_parser import ResponsesAPIEventParser

logger = logging.getLogger(__name__)
_active_runs: dict[int, dict[asyncio.Task, Event]] = {}
_active_runs_lock = Lock()


def _request_chat_stop(run: asyncio.Task) -> None:
    if not run.done() and not run.cancelling():
        run.cancel()


def stop_inprocess_chat(task_id: int, *, timeout: float = 5.0) -> bool:
    """Cancel on the execution loop and wait until the local run exits."""
    with _active_runs_lock:
        runs = tuple(_active_runs.get(task_id, {}).items())
    deadline = monotonic() + timeout
    for run, finished in runs:
        if not finished.is_set():
            try:
                run.get_loop().call_soon_threadsafe(_request_chat_stop, run)
            except RuntimeError:
                if not finished.is_set():
                    return False
    return all(finished.wait(max(0, deadline - monotonic())) for _, finished in runs)


def _is_dispatchable(task_id: int) -> bool:
    with SessionLocal() as db:
        task = task_stores.task_store.get_by_id(db, task_id=task_id)
        return task is not None and task.is_active in TaskResource.is_active_query()


@asynccontextmanager
async def track_inprocess_chat(task_id: int):
    """Track the worker until Chat resources have been released."""
    run = asyncio.current_task()
    assert run is not None
    finished = Event()
    with _active_runs_lock:
        _active_runs.setdefault(task_id, {})[run] = finished
    try:
        if not await asyncio.to_thread(_is_dispatchable, task_id):
            raise RuntimeError("Task is no longer dispatchable")
        yield
    finally:
        with _active_runs_lock:
            runs = _active_runs[task_id]
            del runs[run]
            if not runs:
                del _active_runs[task_id]
            finished.set()


async def dispatch_inprocess_chat(
    request: ExecutionRequest,
    emitter: ResultEmitter,
    event_parser: ResponsesAPIEventParser,
) -> None:
    async with track_inprocess_chat(request.task_id):
        await _dispatch_inprocess_chat(request, emitter, event_parser)


async def _dispatch_inprocess_chat(
    request: ExecutionRequest,
    emitter: ResultEmitter,
    event_parser: ResponsesAPIEventParser,
) -> None:
    """Dispatch Chat type task via in-process chat_shell module.

    Uses chat_shell's ChatService directly for in-process execution.
    Creates a bridge emitter that converts ResponsesAPIEmitter events
    to ResultEmitter events.

    Args:
        request: Execution request
        emitter: Result emitter for event emission
    """
    logger.info(
        f"[ExecutionDispatcher] In-process chat dispatch: "
        f"task_id={request.task_id}, subtask_id={request.subtask_id}"
    )

    try:
        # Import chat_shell's ChatService
        from chat_shell.services.chat_service import ChatService
        from shared.models import EmitterBuilder

        # Create a bridge transport that forwards events to our ResultEmitter
        bridge_transport = ChatShellBridgeTransport(
            emitter=emitter,
            event_parser=event_parser,
            task_id=request.task_id,
            subtask_id=request.subtask_id,
            message_id=request.message_id,
        )

        # Create ResponsesAPIEmitter with bridge transport
        responses_emitter = (
            EmitterBuilder()
            .with_task(request.task_id, request.subtask_id)
            .with_transport(bridge_transport)
            .with_executor_info(name="inprocess-chat", namespace="standalone")
            .build()
        )

        # Create ChatService and process request
        chat_service = ChatService()

        logger.info(
            f"[ExecutionDispatcher] In-process chat: "
            f"task_id={request.task_id}, subtask_id={request.subtask_id}"
        )

        # Call ChatService.chat() which handles all the streaming internally
        await chat_service.chat(request, responses_emitter)

        logger.info(
            f"[ExecutionDispatcher] In-process chat completed: "
            f"task_id={request.task_id}, subtask_id={request.subtask_id}"
        )
    except Exception as e:
        logger.exception(
            f"[ExecutionDispatcher] In-process chat error: "
            f"task_id={request.task_id}, error={e}"
        )
        # Don't emit_error here — the outer dispatch() handler already
        # emits a classified error with format_error_message. Emitting
        # twice causes a race on the frontend.
        raise


class ChatShellBridgeTransport:
    """Transport that bridges chat_shell's ResponsesAPIEmitter to Backend's ResultEmitter.

    This transport receives OpenAI Responses API format events from chat_shell
    and converts them to ExecutionEvent format for the Backend's ResultEmitter.
    """

    def __init__(
        self,
        emitter: ResultEmitter,
        event_parser: ResponsesAPIEventParser,
        task_id: int,
        subtask_id: int,
        message_id: Optional[int] = None,
    ):
        """Initialize the bridge transport.

        Args:
            emitter: Backend's ResultEmitter to forward events to
            event_parser: Parser for converting OpenAI events to ExecutionEvent
            task_id: Task ID
            subtask_id: Subtask ID
            message_id: Optional message ID
        """
        self.emitter = emitter
        self.event_parser = event_parser
        self.task_id = task_id
        self.subtask_id = subtask_id
        self.message_id = message_id

    async def send(
        self,
        event_type: str,
        task_id: int,
        subtask_id: int,
        data: dict,
        message_id: Optional[int] = None,
        executor_name: Optional[str] = None,
        executor_namespace: Optional[str] = None,
    ) -> dict:
        """Send event by converting and forwarding to ResultEmitter.

        Args:
            event_type: OpenAI Responses API event type
            task_id: Task ID
            subtask_id: Subtask ID
            data: Event data
            message_id: Optional message ID
            executor_name: Optional executor name
            executor_namespace: Optional executor namespace

        Returns:
            Status dict indicating success
        """
        msg_id = message_id or self.message_id

        # Parse event using shared parser
        parsed_event = self.event_parser.parse(
            task_id=self.task_id,
            subtask_id=self.subtask_id,
            message_id=msg_id,
            event_type=event_type,
            data=data,
        )

        if parsed_event:
            await self.emitter.emit(parsed_event)

        return {"status": "success"}
