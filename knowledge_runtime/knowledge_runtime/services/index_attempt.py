# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Run one claimed index attempt independently of the caller's HTTP wait."""

import asyncio
import logging
from collections.abc import Awaitable
from contextlib import suppress
from typing import Any, cast
from uuid import uuid4

import httpx
from fastapi import HTTPException
from redis.asyncio import Redis
from redis.exceptions import RedisError
from sqlalchemy import select

from knowledge_runtime.config import get_settings
from knowledge_runtime.models.knowledge_document import KnowledgeDocument
from knowledge_runtime.services.admin_executor import AdminExecutor
from knowledge_runtime.services.index_executor import IndexExecutor
from shared.db.sync_session import get_session_factory
from shared.knowledge_cleanup import ExternalEngineCleanupError
from shared.knowledge_contracts.index_execution import (
    INDEX_CLAIM_TTL_SECONDS,
    INDEX_HEARTBEAT_INTERVAL_SECONDS,
    INDEX_HEARTBEAT_TTL_SECONDS,
    index_claim_key,
    index_heartbeat_key,
)
from shared.models import (
    RemoteDeleteDocumentIndexRequest,
    RemoteIndexAttempt,
    RemoteIndexFailure,
    RemoteIndexRequest,
    RemoteIndexResult,
    RemoteIndexSuccess,
)
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)
_running_attempts: set[asyncio.Task] = set()

_RENEW_HEARTBEAT = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 0
"""
_CALLBACK_DELAYS_SECONDS = (0, 1, 2, 4)


async def execute_index_attempt(
    request: RemoteIndexRequest,
    *,
    document_id: int,
    attempt: RemoteIndexAttempt,
    redis: Redis,
) -> dict[str, Any]:
    """Keep the execution and callback alive when the requesting task is cancelled."""
    task = asyncio.create_task(_execute(request, document_id, attempt, redis))
    _running_attempts.add(task)
    task.add_done_callback(_forget_attempt)
    return await asyncio.shield(task)


def _forget_attempt(task: asyncio.Task) -> None:
    _running_attempts.discard(task)
    if not task.cancelled() and (error := task.exception()) is not None:
        logger.warning("Unexpected error in background index attempt", exc_info=error)


def _is_current(
    knowledge_base_id: int,
    document_id: int,
    generation: int,
    *,
    before_write: bool = False,
) -> bool:
    query = select(KnowledgeDocument.id).where(
        KnowledgeDocument.id == document_id,
        KnowledgeDocument.kind_id == knowledge_base_id,
        KnowledgeDocument.index_generation == generation,
        KnowledgeDocument.index_status == "indexing",
    )
    if before_write:
        # Wait for any concurrent timeout finalization to commit before writing.
        query = query.with_for_update(read=True)
    with get_session_factory()() as db:
        return db.scalar(query) is not None


async def _renew_heartbeat(redis: Redis, key: str, owner: str) -> None:
    while True:
        await asyncio.sleep(INDEX_HEARTBEAT_INTERVAL_SECONDS)
        try:
            renewed = await cast(
                Awaitable[int],
                redis.eval(
                    _RENEW_HEARTBEAT, 1, key, owner, str(INDEX_HEARTBEAT_TTL_SECONDS)
                ),
            )
            if not renewed:
                return
        except RedisError:
            logger.exception("Failed to renew index heartbeat: key=%s", key)


async def _claim(
    redis: Redis, document_id: int, generation: int, heartbeat: str, owner: str
) -> bool:
    try:
        claimed = await redis.set(
            index_claim_key(document_id, generation),
            owner,
            nx=True,
            ex=INDEX_CLAIM_TTL_SECONDS,
        )
        if not claimed:
            return False
        if await redis.set(heartbeat, owner, nx=True, ex=INDEX_HEARTBEAT_TTL_SECONDS):
            return True
    except RedisError:
        logger.exception(
            "Could not claim index attempt: document_id=%s generation=%s",
            document_id,
            generation,
        )
    raise HTTPException(503, detail="index_admission_failed")


@trace_async("knowledge_runtime.index_attempt")
async def _execute(
    request: RemoteIndexRequest,
    document_id: int,
    attempt: RemoteIndexAttempt,
    redis: Redis,
) -> dict[str, Any]:
    generation = attempt.generation
    if not await asyncio.to_thread(
        _is_current, request.knowledge_base_id, document_id, generation
    ):
        return {"status": "pending", "reason": "index_attempt_not_current"}

    heartbeat = index_heartbeat_key(document_id, generation)
    owner = uuid4().hex
    if not await _claim(redis, document_id, generation, heartbeat, owner):
        return {"status": "pending", "reason": "index_attempt_already_claimed"}

    logger.info(
        "Claimed Runtime index: document_id=%s generation=%s", document_id, generation
    )
    renewal = asyncio.create_task(_renew_heartbeat(redis, heartbeat, owner))
    try:
        return await _index_and_report(request, document_id, attempt)
    finally:
        renewal.cancel()
        with suppress(asyncio.CancelledError):
            await renewal


class _IndexCleanupUnconfirmed(Exception):
    """The cleanup caller stopped waiting without a confirmed outcome."""


async def _index_and_report(
    request: RemoteIndexRequest, document_id: int, attempt: RemoteIndexAttempt
) -> dict[str, Any]:
    generation = attempt.generation
    admin = AdminExecutor()
    cleanup = RemoteDeleteDocumentIndexRequest(
        knowledge_base_id=request.knowledge_base_id,
        user_id=request.user_id,
        document_ref=str(document_id),
        authorized_resources=attempt.cleanup_resources,
    )
    storage_started = False

    async def clean_before_write() -> None:
        nonlocal storage_started
        if not await asyncio.to_thread(
            _is_current,
            request.knowledge_base_id,
            document_id,
            generation,
            before_write=True,
        ):
            raise ValueError("Index attempt is no longer current")
        storage_started = True
        try:
            cleaned = await admin.delete_document_index(
                cleanup, require_confirmation=True
            )
        except (TimeoutError, ConnectionError) as exc:
            raise _IndexCleanupUnconfirmed() from exc
        except ExternalEngineCleanupError as exc:
            if exc.reason in {"timeout", "connection_failed"}:
                raise _IndexCleanupUnconfirmed() from exc
            raise
        logger.info(
            "Cleaned old document index: document_id=%s generation=%s deleted_chunks=%s",
            document_id,
            generation,
            cleaned["deleted_chunks"],
        )

    index_name = None
    result: RemoteIndexSuccess | RemoteIndexFailure
    try:
        index = await IndexExecutor().execute(request, before_write=clean_before_write)
        if index.get("status") != "success":
            raise ValueError("Document index write was not confirmed")
        chunks = index.get("chunks_data")
        if chunks and not attempt.store_chunks:
            chunks = {
                key: chunks[key]
                for key in ("splitter_subtype", "qa_pair_count")
                if key in chunks
            }
        indexed_count = index.get("indexed_count", index.get("chunk_count"))
        if not isinstance(indexed_count, int):
            raise ValueError("Document index did not return a chunk count")
        result = RemoteIndexSuccess(indexed_count=indexed_count, chunks_data=chunks)
        index_name = index.get("index_name")
        logger.info(
            "Wrote document index: document_id=%s generation=%s indexed_count=%s",
            document_id,
            generation,
            result.indexed_count,
        )
    except _IndexCleanupUnconfirmed:
        logger.warning(
            "Index cleanup outcome unknown: document_id=%s generation=%s",
            document_id,
            generation,
        )
        return {"status": "pending", "reason": "index_cleanup_unconfirmed"}
    except Exception as exc:
        logger.warning(
            "Index execution failed: document_id=%s generation=%s error_type=%s",
            document_id,
            generation,
            type(exc).__name__,
        )
        details = getattr(exc, "details", None) or {}
        code = getattr(exc, "code", None)
        if code is None and isinstance(exc, TimeoutError):
            code = "indexing_timeout"
        model = details.get("model")
        result = RemoteIndexFailure(
            error_code=code if isinstance(code, str) else None,
            error_model=model if isinstance(model, str) else None,
        )

    callback = RemoteIndexResult(
        knowledge_base_id=request.knowledge_base_id,
        document_id=document_id,
        generation=generation,
        result=result,
        summary=attempt.summary,
    )
    delivered = await _deliver_result(
        callback, admin, cleanup if storage_started else None
    )
    if not delivered:
        return {"status": "pending", "reason": "index_result_unconfirmed"}
    return {
        "status": result.status,
        "indexed_count": getattr(result, "indexed_count", 0),
        "index_name": index_name,
    }


async def _deliver_result(
    callback: RemoteIndexResult,
    admin: AdminExecutor,
    cleanup: RemoteDeleteDocumentIndexRequest | None,
) -> bool:
    settings = get_settings()
    base_url = settings.backend_internal_url.rstrip("/")
    api_prefix = settings.backend_api_prefix.rstrip("/")
    if not base_url.endswith(api_prefix):
        base_url = f"{base_url}{api_prefix}"
    url = f"{base_url}/internal/rag/index-result"
    headers = {
        "Authorization": f"Bearer {settings.internal_service_token.strip()}",
        "Content-Type": "application/json",
    }
    body = await asyncio.to_thread(callback.model_dump_json, exclude_none=True)
    async with httpx.AsyncClient(timeout=30.0) as client:
        for ordinal, delay in enumerate(_CALLBACK_DELAYS_SECONDS, 1):
            if delay:
                await asyncio.sleep(delay)
            try:
                response = await client.post(url, content=body, headers=headers)
                if response.is_success:
                    return True
                if response.status_code == 409:
                    return False
                if (
                    response.status_code == 404
                    and response.json().get("detail") == "index_document_missing"
                ):
                    if cleanup is not None:
                        await admin.delete_document_index(
                            cleanup, require_confirmation=True
                        )
                    return False
                response.raise_for_status()
            except Exception as exc:
                logger.warning(
                    "Index callback failed: document_id=%s generation=%s attempt=%s error_type=%s http_status=%s",
                    callback.document_id,
                    callback.generation,
                    ordinal,
                    type(exc).__name__,
                    (
                        exc.response.status_code
                        if isinstance(exc, httpx.HTTPStatusError)
                        else None
                    ),
                )
    return False
