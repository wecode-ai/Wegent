# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""The runtime index entry consumes the request the Backend index task sends."""

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from knowledge_runtime.api.endpoints import index as index_endpoint
from knowledge_runtime.config import Settings
from knowledge_runtime.services.index_executor import IndexExecutor
from knowledge_runtime.services.index_jobs import IndexJob, IndexJobs
from shared.models import (
    PresignedUrlContentRef,
    RemoteAuthorizedRetrievalResources,
    RemoteIndexRequest,
    RemoteRetrievalResourceRef,
)
from shared.models.knowledge_runtime_protocol import RemoteIndexUpdate


def _index_request() -> RemoteIndexRequest:
    """The payload shape the Backend index task posts to /internal/rag/index."""
    return RemoteIndexRequest(
        knowledge_base_id=7,
        user_id=42,
        document_id=100,
        attempt={"generation": 5},
        source_file="release-notes.md",
        file_extension=".md",
        content_ref=PresignedUrlContentRef(
            kind="presigned_url",
            url="https://storage.example.com/release-notes.md",
        ),
        authorized_resources=RemoteAuthorizedRetrievalResources(
            operation="index",
            knowledge_base_id=7,
            index_owner_user_id=42,
            retriever=RemoteRetrievalResourceRef(
                kind="Retriever", name="retriever-a", namespace="default"
            ),
            embedding_model=RemoteRetrievalResourceRef(
                kind="Model", name="embed-a", namespace="default"
            ),
        ),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("submission_id", [None, "web-attempt"])
async def test_index_endpoint_accepts_before_execution_and_rejects_overload(
    monkeypatch, submission_id
):
    started = asyncio.Event()
    heartbeat_sent = asyncio.Event()
    complete = asyncio.Event()
    callbacks = []

    async def execute(_executor, request, *, job):
        assert request.attempt.generation == 5
        assert request.attempt.submission_id == submission_id
        started.set()
        await complete.wait()
        return {"chunks_data": {"total_count": 3}}

    def backend(request):
        import json

        callbacks.append(json.loads(request.content))
        if callbacks[-1]["event"] == "heartbeat":
            heartbeat_sent.set()
        assert request.url.path == "/api/internal/rag/index/100/state"
        return httpx.Response(204)

    monkeypatch.setattr(IndexExecutor, "execute", execute)
    app = FastAPI()
    app.include_router(index_endpoint.router, prefix="/internal/rag")
    jobs = app.state.index_jobs = IndexJobs(Settings(index_concurrency=1))
    jobs.limit = 1
    await jobs.client.aclose()
    jobs.client = httpx.AsyncClient(
        base_url=jobs.client.base_url, transport=httpx.MockTransport(backend)
    )
    request = _index_request()
    request.attempt.submission_id = submission_id
    body = request.model_dump(mode="json")
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://runtime"
        ) as client:
            legacy = {key: value for key, value in body.items() if key != "attempt"}
            assert (
                await client.post("/internal/rag/index", json=legacy)
            ).status_code == 422
            accepted = await client.post("/internal/rag/index", json=body)
            assert accepted.status_code == 202
            await asyncio.wait_for(started.wait(), timeout=1)
            await asyncio.wait_for(heartbeat_sent.wait(), timeout=1)
            assert [callback["event"] for callback in callbacks] == ["heartbeat"]
            rejected = await client.post("/internal/rag/index", json=body)
            assert rejected.status_code == 429
            assert rejected.json()["code"] == "index_overloaded"
    finally:
        complete.set()
        await jobs.close()
    ownership = {"submission_id": submission_id} if submission_id else {}
    assert callbacks == [
        {
            "event": "heartbeat",
            "generation": 5,
            "trigger_summary": False,
            **ownership,
        },
        {
            "event": "success",
            "generation": 5,
            "chunks": {"total_count": 3},
            "trigger_summary": True,
            "summary_actor_user_id": 42,
            **ownership,
        },
    ]


@pytest.mark.asyncio
async def test_deleted_document_callback_retries_compensation(monkeypatch):
    monkeypatch.delattr(asyncio, "timeout_at", raising=False)
    jobs = IndexJobs(Settings())
    job = IndexJob(_index_request(), jobs)
    job.replacement_started = True
    job.cleanup = AsyncMock(
        side_effect=[RuntimeError("storage unavailable"), {"deleted_chunks": 2}]
    )
    job.send = AsyncMock(return_value="document_not_found")
    monkeypatch.setattr(
        "knowledge_runtime.services.index_jobs.asyncio.sleep", AsyncMock()
    )
    try:
        await job.finish(RemoteIndexUpdate(generation=5, event="success"))
    finally:
        await jobs.close()
    assert job.cleanup.await_count == 2


def test_index_request_keeps_the_authorized_references() -> None:
    """The wire request carries only references, not resolved configuration."""
    payload = _index_request().model_dump(mode="json", exclude_none=True)

    assert payload["authorized_resources"] == {
        "operation": "index",
        "knowledge_base_id": 7,
        "index_owner_user_id": 42,
        "retriever": {
            "kind": "Retriever",
            "name": "retriever-a",
            "namespace": "default",
        },
        "embedding_model": {
            "kind": "Model",
            "name": "embed-a",
            "namespace": "default",
        },
        "explicit_selection": False,
    }
    assert "retriever_config" not in payload
    assert "embedding_model_config" not in payload
