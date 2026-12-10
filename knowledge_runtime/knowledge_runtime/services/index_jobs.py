# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admit and supervise the Runtime's bounded in-process indexing jobs."""

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from threading import Event

import httpx
from fastapi.responses import JSONResponse

from knowledge_runtime.config import Settings
from knowledge_runtime.services.index_executor import IndexExecutor
from shared.event_reporting.catalogs.knowledge import (
    error_code_for,
    loaded_scalar,
    observe,
)
from shared.knowledge_contracts.retrieval_scope import (
    INDEX_GENERATION_CAPABILITY_HEADER,
)
from shared.models.knowledge_runtime_protocol import (
    RemoteIndexRequest,
    RemoteIndexUpdate,
    RemoteRagError,
)
from shared.telemetry.context import get_request_id

logger = logging.getLogger(__name__)
HEARTBEAT_SECONDS = 60
CALLBACK_RETRY_SECONDS = 120


class IndexAttemptEnded(Exception):
    """The Backend no longer permits this attempt to mutate the index."""


def _callback_outcome(response: httpx.Response) -> str:
    if response.status_code in {404, 409}:
        try:
            detail = response.json().get("detail")
        except (AttributeError, ValueError):
            detail = None
        if detail in (
            "document_not_found",
            "inactive_attempt",
            "index_generation_unsupported",
        ):
            return detail
    response.raise_for_status()
    return "active"


def _retryable_callback(error: httpx.HTTPError) -> bool:
    if isinstance(error, httpx.HTTPStatusError):
        status = error.response.status_code
        return status in {404, 408, 429} or status >= 500
    return True


class IndexJob:
    def __init__(self, request: RemoteIndexRequest, jobs: "IndexJobs") -> None:
        self.request = request
        self.jobs = jobs
        self.path = f"internal/rag/index/{request.document_id}/state"
        self.stopped = Event()
        self.cleanup: Callable[[], Awaitable[dict]] | None = None
        self.replacement_started = False

    def check_running(self) -> None:
        if self.stopped.is_set():
            raise IndexAttemptEnded("Index job stopped")

    def check(self, *, replace: bool = False, generation_tagged: bool = False) -> None:
        """Check ownership immediately before storage mutation, in the write thread."""
        self.check_running()
        update = RemoteIndexUpdate(
            generation=self.request.attempt.generation,
            event="replace" if replace else "check",
        )
        deadline = time.monotonic() + CALLBACK_RETRY_SECONDS
        delay = 1
        while True:
            try:
                outcome = _callback_outcome(
                    self.jobs.sync_client.post(
                        self.path,
                        json=update.model_dump(),
                        headers=(
                            {INDEX_GENERATION_CAPABILITY_HEADER: "1"}
                            if generation_tagged
                            else None
                        ),
                    )
                )
                break
            except httpx.HTTPError as error:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not _retryable_callback(error):
                    raise
                self.stopped.wait(min(delay, remaining))
                self.check_running()
                delay = min(delay * 2, 15)
        if outcome != "active":
            raise IndexAttemptEnded(outcome)
        self.check_running()
        if replace:
            self.replacement_started = True

    async def heartbeat(self) -> None:
        update = RemoteIndexUpdate(
            generation=self.request.attempt.generation, event="heartbeat"
        )
        while True:
            try:
                if await self.send(update) != "active":
                    self.stopped.set()
                    return
            except httpx.HTTPError:
                logger.warning(
                    "Index heartbeat failed: document_id=%s", self.request.document_id
                )
            await asyncio.sleep(HEARTBEAT_SECONDS)

    async def send(self, update: RemoteIndexUpdate) -> str:
        response = await self.jobs.client.post(
            self.path, json=update.model_dump(exclude_none=True)
        )
        return _callback_outcome(response)

    async def finish(self, update: RemoteIndexUpdate) -> None:
        try:
            await asyncio.wait_for(
                self._deliver_result(update), timeout=CALLBACK_RETRY_SECONDS
            )
        except asyncio.TimeoutError:
            logger.error(
                "Index callback or cleanup exhausted: document_id=%s generation=%s",
                self.request.document_id,
                update.generation,
            )

    async def _deliver_result(self, update: RemoteIndexUpdate) -> None:
        delay = 1
        while True:
            try:
                outcome = await self.send(update)
                if (
                    outcome == "document_not_found"
                    and self.replacement_started
                    and self.cleanup
                ):
                    try:
                        await self.cleanup()
                    except Exception as error:
                        logger.warning(
                            "Failed to clean index for deleted document %s: %s",
                            self.request.document_id,
                            type(error).__name__,
                        )
                    else:
                        return
                else:
                    return
            except httpx.HTTPError as error:
                if not _retryable_callback(error):
                    logger.error(
                        "Index callback rejected: document_id=%s",
                        self.request.document_id,
                    )
                    return
            await asyncio.sleep(delay)
            delay = min(delay * 2, 15)

    async def run(self) -> None:
        heartbeat = asyncio.create_task(self.heartbeat())
        try:
            await self.finish(await self.execute())
        finally:
            heartbeat.cancel()
            await asyncio.gather(heartbeat, return_exceptions=True)

    async def execute(self) -> RemoteIndexUpdate:
        attempt = self.request.attempt
        result = None
        error = None
        try:
            result = await IndexExecutor().execute(self.request, job=self)
        except asyncio.CancelledError as exc:
            error = exc
            raise
        except Exception as exc:
            error = exc
            if not isinstance(exc, IndexAttemptEnded):
                logger.warning(
                    "Index execution failed: document_id=%s generation=%s error_type=%s",
                    self.request.document_id,
                    attempt.generation,
                    type(exc).__name__,
                )
            code = getattr(exc, "code", None)
            if not isinstance(code, str):
                timeout = (
                    isinstance(exc, (TimeoutError, httpx.TimeoutException))
                    or "deadline exceeded" in str(exc).lower()
                )
                code = "indexing_timeout" if timeout else "indexing_failed"
            details = getattr(exc, "details", None)
            model = details.get("model") if isinstance(details, dict) else None
            return RemoteIndexUpdate(
                generation=attempt.generation,
                event="failure",
                error=RemoteRagError(
                    code=code,
                    message=code,
                    details={"model": model} if isinstance(model, str) else None,
                ),
            )
        finally:
            observe(
                "knowledge.index.execution.finished",
                lambda: {
                    "kb_id": self.request.knowledge_base_id,
                    "document_id": self.request.document_id,
                    "status": "failure" if error else "success",
                    "error_code": error_code_for(error) if error else None,
                    "data": {
                        "execution_mode": "remote",
                        "request_id": get_request_id(),
                        "chunk_count": loaded_scalar(result, "indexed_count"),
                        "generation": attempt.generation,
                        "trigger": attempt.trigger,
                    },
                },
            )
        return RemoteIndexUpdate(
            generation=attempt.generation,
            event="success",
            chunks=result.get("chunks_data"),
            trigger_summary=attempt.trigger_summary,
            summary_actor_user_id=(
                self.request.user_id
                if attempt.trigger_summary and self.request.user_id > 0
                else None
            ),
        )


class IndexJobs:
    def __init__(self, settings: Settings) -> None:
        self.limit = settings.index_concurrency
        self.shutdown_seconds = settings.index_shutdown_seconds
        self.draining = False
        self.jobs: dict[asyncio.Task, IndexJob] = {}
        backend_url = httpx.URL(settings.backend_internal_url)
        base_path = backend_url.path.rstrip("/")
        api_prefix = settings.backend_api_prefix.rstrip("/")
        if not base_path.endswith(api_prefix):
            base_path += api_prefix
        client_config = {
            "base_url": backend_url.copy_with(path=f"{base_path}/"),
            "headers": {
                "Authorization": f"Bearer {settings.internal_service_token.strip()}"
            },
            "timeout": httpx.Timeout(5, connect=2),
        }
        self.client = httpx.AsyncClient(**client_config)
        self.sync_client = httpx.Client(**client_config)

    def submit(self, request: RemoteIndexRequest) -> JSONResponse:
        if self.draining or len(self.jobs) >= self.limit:
            code = "index_draining" if self.draining else "index_overloaded"
            body = RemoteRagError(
                code=code, message="Index submission refused", retryable=True
            )
            return JSONResponse(
                status_code=503 if self.draining else 429, content=body.model_dump()
            )
        job = IndexJob(request, self)
        task = asyncio.create_task(job.run())
        self.jobs[task] = job
        task.add_done_callback(self._completed)
        return JSONResponse(status_code=202, content={"status": "accepted"})

    def _completed(self, task: asyncio.Task) -> None:
        self.jobs.pop(task, None)
        if not task.cancelled() and (error := task.exception()) is not None:
            logger.error("Index job failed unexpectedly", exc_info=error)

    async def close(self) -> None:
        self.draining = True
        if self.jobs:
            stop_seconds = min(5, self.shutdown_seconds / 2)
            _, pending = await asyncio.wait(
                tuple(self.jobs), timeout=self.shutdown_seconds - stop_seconds
            )
            for task in pending:
                if job := self.jobs.get(task):
                    job.stopped.set()
            if pending:
                _, pending = await asyncio.wait(pending, timeout=stop_seconds)
                for task in pending:
                    task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
            # Cancellation leaves an in-flight RPC alone. The guard blocks subsequent calls.
        await self.client.aclose()
        self.sync_client.close()
