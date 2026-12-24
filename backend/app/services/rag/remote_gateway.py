# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

import httpx
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.subtask_context import ContextType
from app.services.context import context_service
from app.services.rag.content_refs import build_content_ref_for_attachment
from app.services.rag.reporting import report_query_execution
from app.services.rag.runtime_specs import (
    DeleteRuntimeSpec,
    DropKnowledgeIndexRuntimeSpec,
    IndexRuntimeSpec,
    ListChunksRuntimeSpec,
    PurgeKnowledgeRuntimeSpec,
    QueryRuntimeSpec,
)
from shared.models import (
    RemoteDeleteDocumentIndexRequest,
    RemoteDropKnowledgeIndexRequest,
    RemoteIndexRequest,
    RemoteListChunksRequest,
    RemoteListChunksResponse,
    RemotePurgeKnowledgeIndexRequest,
    RemoteQueryRequest,
    RemoteQueryResponse,
    RemoteRagError,
    RemoteTestConnectionRequest,
    RemoteTestConnectionResponse,
)
from shared.models.knowledge_runtime_protocol import (
    CANDIDATE_PROTOCOL_VERSION,
    RemoteCandidateQuery,
    RemoteCandidateResponse,
    RemoteIndexAttempt,
)


class IndexSubmissionUnknown(RuntimeError):
    """The request may already be running in Knowledge Runtime."""


class RemoteRagGatewayError(RuntimeError):
    """Raised when knowledge_runtime returns an error response."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "remote_request_failed",
        retryable: bool = False,
        status_code: int | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.status_code = status_code
        self.details = details

    @property
    def is_index_backpressure(self) -> bool:
        return (self.status_code, self.code) in {
            (429, "index_overloaded"),
            (503, "index_draining"),
        }


class CandidateUnsupported(RemoteRagGatewayError):
    """Only protocol incompatibility permits restarting the ordinary query."""


class CandidateOverflow(RemoteRagGatewayError):
    """A candidate response batch exceeded the shared byte budget."""


class RemoteRagGateway:
    """Send authorized resource references for Runtime-owned execution."""

    def __init__(
        self,
        *,
        base_url: str | None = None,
        timeout: float = 30.0,
        auth_token: str | None = None,
    ) -> None:
        self._base_url = (base_url or settings.KNOWLEDGE_RUNTIME_URL).rstrip("/")
        self._timeout = timeout
        # Priority: 1. explicit auth_token, 2. INTERNAL_SERVICE_TOKEN
        self._auth_token = auth_token or settings.INTERNAL_SERVICE_TOKEN

    async def _post_model(
        self, path: str, payload: Any, *, submit_index: bool = False
    ) -> dict[str, Any]:
        headers = {}
        if self._auth_token:
            headers["Authorization"] = f"Bearer {self._auth_token}"

        effective_timeout: httpx.Timeout | float = (
            httpx.Timeout(5.0, connect=2.0) if submit_index else self._timeout
        )
        request_payload = payload.model_dump(mode="json", exclude_none=True)
        if (
            isinstance(payload, RemoteQueryRequest)
            and not payload.deduplicate_by_document
        ):
            # Default searches retain the wire contract of the previous Runtime.
            request_payload.pop("deduplicate_by_document", None)

        try:
            async with httpx.AsyncClient(timeout=effective_timeout) as client:
                response = await client.post(
                    f"{self._base_url}{path}",
                    json=request_payload,
                    headers=headers,
                )
        except httpx.RequestError as exc:
            if submit_index:
                if not isinstance(
                    exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout)
                ):
                    raise IndexSubmissionUnknown(
                        "Index submission response lost"
                    ) from exc
                raise RemoteRagGatewayError(
                    "Cannot connect to Knowledge Runtime", code="index_submit_connect"
                ) from exc
            raise RemoteRagGatewayError(
                f"knowledge_runtime transport error: {exc}",
                code="remote_transport_error",
                retryable=True,
                details={"path": path},
            ) from exc

        if submit_index and response.status_code == 202:
            return {"status": "accepted"}
        if submit_index and (response.is_success or response.status_code in {502, 504}):
            raise IndexSubmissionUnknown(
                f"Unconfirmed index submission: {response.status_code}"
            )
        if submit_index or response.is_error:
            self._raise_remote_error(response)
        return response.json()

    @staticmethod
    def _raise_remote_error(response: httpx.Response) -> None:
        payload: dict[str, Any] | None = None
        try:
            raw_payload = response.json()
            if isinstance(raw_payload, dict):
                payload = raw_payload
        except ValueError:
            payload = None

        if payload is not None:
            try:
                remote_error = RemoteRagError.model_validate(payload)
            except ValidationError:
                remote_error = None
            else:
                raise RemoteRagGatewayError(
                    remote_error.message,
                    code=remote_error.code,
                    retryable=remote_error.retryable,
                    status_code=response.status_code,
                    details=remote_error.details,
                )

        raise RemoteRagGatewayError(
            response.text
            or f"knowledge_runtime request failed: {response.status_code}",
            status_code=response.status_code,
        )

    async def index_document(
        self,
        spec: IndexRuntimeSpec,
        *,
        db: Session | None = None,
    ) -> dict[str, Any]:
        if spec.source.source_type != "attachment" or spec.source.attachment_id is None:
            raise ValueError("RemoteRagGateway only supports attachment sources")

        payload = _build_remote_index_request(spec, db=db)
        for attempt in range(3):
            try:
                return await self._post_model(
                    "/internal/rag/index", payload, submit_index=True
                )
            except RemoteRagGatewayError as exc:
                if exc.code != "index_submit_connect" or attempt == 2:
                    raise
                await asyncio.sleep(2**attempt)
        raise AssertionError("Unreachable index submission state")

    @staticmethod
    def _candidate_wire_payload(
        spec: QueryRuntimeSpec, windows: dict[str, int]
    ) -> dict[str, Any]:
        payload = RemoteCandidateQuery(
            protocol=CANDIDATE_PROTOCOL_VERSION,
            windows=windows,
            knowledge_base_ids=spec.knowledge_base_ids,
            user_id=spec.user_id,
            query=spec.query,
            search_hints=spec.search_hints,
            max_results=spec.max_results,
            deduplicate_by_document=spec.deduplicate_by_document,
            authorized_resources=spec.authorized_resources or None,
            knowledge_base_retrieval_overrides=(
                spec.knowledge_base_retrieval_overrides or None
            ),
            scope=spec.scope,
            metadata_condition=spec.metadata_condition,
        )
        return payload.model_dump(mode="json", exclude_none=True)

    def _classify_candidate_error(
        self, response: httpx.Response, content: bytes
    ) -> None:
        if response.status_code in {404, 405}:
            raise CandidateUnsupported(
                "Candidate protocol unsupported", status_code=response.status_code
            )
        try:
            payload = json.loads(content)
        except ValueError:
            payload = None
        if response.status_code == 422:
            details = payload.get("detail") if isinstance(payload, dict) else None
            if (
                isinstance(details, list)
                and details
                and all(
                    isinstance(item, dict)
                    and item.get("type") == "extra_forbidden"
                    and isinstance(item.get("loc"), list)
                    and len(item["loc"]) >= 2
                    and item["loc"][0] == "body"
                    and item["loc"][1] in {"protocol", "windows"}
                    for item in details
                )
            ):
                raise CandidateUnsupported(
                    "Candidate protocol unsupported", status_code=422
                )
        error = httpx.Response(response.status_code, content=content)
        self._raise_remote_error(error)

    async def _read_candidate_stream(
        self,
        body: dict[str, Any],
        headers: dict[str, str],
        timeout: httpx.Timeout,
        byte_budget: Any,
    ) -> tuple[int, bytes, bool]:
        from app.services.rag.rerank import rerank_runtime_client

        async with rerank_runtime_client().stream(
            "POST",
            f"{self._base_url}/internal/rag/candidates",
            json=body,
            headers=headers,
            timeout=timeout,
        ) as response:
            data = bytearray()
            async for chunk in response.aiter_bytes(chunk_size=32768):
                if not response.is_success:
                    if len(data) + len(chunk) > 65536:
                        break
                elif not byte_budget.consume(len(chunk)):
                    raise CandidateOverflow("Candidate batch exceeds budget")
                data.extend(chunk)
            return response.status_code, bytes(data), response.is_success

    async def query_candidates(
        self,
        spec: QueryRuntimeSpec,
        *,
        windows: dict[str, int],
        deadline: float,
        byte_budget: Any,
    ) -> RemoteCandidateResponse:
        """Query the versioned candidate endpoint on a dedicated runtime pool."""
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RemoteRagGatewayError(
                "Candidate retrieval deadline exceeded", status_code=504
            )
        headers = {}
        if self._auth_token:
            headers["Authorization"] = f"Bearer {self._auth_token}"
        body = self._candidate_wire_payload(spec, windows)
        timeout = httpx.Timeout(remaining, connect=min(0.5, remaining))
        try:
            status, content, success = await asyncio.wait_for(
                self._read_candidate_stream(body, headers, timeout, byte_budget),
                remaining,
            )
        except (CandidateOverflow, RemoteRagGatewayError):
            raise
        except asyncio.TimeoutError:
            raise RemoteRagGatewayError(
                "Candidate retrieval deadline exceeded", status_code=504
            ) from None
        except httpx.RequestError as exc:
            raise RemoteRagGatewayError(
                "knowledge_runtime transport error",
                code="remote_transport_error",
                retryable=True,
                details={"path": "/internal/rag/candidates"},
            ) from exc
        if not success:
            response = httpx.Response(status, content=content)
            self._classify_candidate_error(response, content)
        try:
            payload = json.loads(content)
        except ValueError:
            raise RemoteRagGatewayError(
                "Invalid candidate response", status_code=502
            ) from None
        if not isinstance(payload, dict):
            raise RemoteRagGatewayError("Invalid candidate response", status_code=502)
        if payload.get("protocol") != CANDIDATE_PROTOCOL_VERSION:
            raise CandidateUnsupported("Candidate protocol version mismatch")
        if "groups" not in payload or "records" not in payload:
            raise CandidateUnsupported("Incomplete candidate receipt")
        try:
            return RemoteCandidateResponse.model_validate(payload)
        except ValidationError:
            raise RemoteRagGatewayError(
                "Invalid candidate response", status_code=502
            ) from None

    async def query(
        self,
        spec: QueryRuntimeSpec,
        *,
        db: Session | None = None,
    ) -> dict[str, Any]:
        del db
        payload = RemoteQueryRequest(
            knowledge_base_ids=spec.knowledge_base_ids,
            user_id=spec.user_id,
            query=spec.query,
            search_hints=spec.search_hints,
            max_results=spec.max_results,
            deduplicate_by_document=spec.deduplicate_by_document,
            authorized_resources=spec.authorized_resources or None,
            knowledge_base_retrieval_overrides=(
                spec.knowledge_base_retrieval_overrides or None
            ),
            scope=spec.scope,
            metadata_condition=spec.metadata_condition,
        )

        async def execute() -> dict[str, Any]:
            response_payload = await self._post_model("/internal/rag/query", payload)
            response = RemoteQueryResponse.model_validate(response_payload)
            return {
                "mode": "rag_retrieval",
                **response.model_dump(),
            }

        remaining: float | None = None
        if spec.query_deadline is not None:
            remaining = spec.query_deadline - time.monotonic()
            if remaining <= 0:
                raise RemoteRagGatewayError(
                    "Retrieval deadline exceeded", status_code=504
                )
        operation = report_query_execution(
            execution_mode="remote",
            spec=spec,
            execute=execute,
        )
        if remaining is None:
            return await operation
        try:
            return await asyncio.wait_for(operation, remaining)
        except asyncio.TimeoutError:
            raise RemoteRagGatewayError(
                "Retrieval deadline exceeded", status_code=504
            ) from None

    async def delete_document_index(
        self,
        spec: DeleteRuntimeSpec,
        *,
        db: Session | None = None,
    ) -> dict[str, Any]:
        del db
        payload = RemoteDeleteDocumentIndexRequest(
            knowledge_base_id=spec.knowledge_base_id,
            user_id=spec.index_owner_user_id,
            authorized_resources=spec.authorized_resources,
            document_ref=spec.document_ref,
        )
        return await self._post_model("/internal/rag/delete-document-index", payload)

    async def purge_knowledge_index(
        self,
        spec: PurgeKnowledgeRuntimeSpec,
        *,
        db: Session,
    ) -> dict[str, Any]:
        del db
        payload = RemotePurgeKnowledgeIndexRequest(
            knowledge_base_id=spec.knowledge_base_id,
            user_id=spec.index_owner_user_id,
            authorized_resources=spec.authorized_resources,
        )
        return await self._post_model("/internal/rag/purge-knowledge-index", payload)

    async def drop_knowledge_index(
        self,
        spec: DropKnowledgeIndexRuntimeSpec,
        *,
        db: Session,
    ) -> dict[str, Any]:
        del db
        payload = RemoteDropKnowledgeIndexRequest(
            knowledge_base_id=spec.knowledge_base_id,
            user_id=spec.index_owner_user_id,
            authorized_resources=spec.authorized_resources,
        )
        return await self._post_model("/internal/rag/drop-knowledge-index", payload)

    async def list_chunks(
        self,
        spec: ListChunksRuntimeSpec,
        *,
        db: Session | None = None,
    ) -> dict[str, Any]:
        del db
        payload = RemoteListChunksRequest(
            knowledge_base_id=spec.knowledge_base_id,
            user_id=spec.index_owner_user_id,
            authorized_resources=spec.authorized_resources,
            max_chunks=spec.max_chunks,
            query=spec.query,
            metadata_condition=spec.metadata_condition,
        )
        response_payload = await self._post_model("/internal/rag/all-chunks", payload)
        response = RemoteListChunksResponse.model_validate(response_payload)
        return response.model_dump()

    async def test_connection(
        self,
        request: RemoteTestConnectionRequest,
    ) -> dict[str, Any]:
        response_payload = await self._post_model(
            "/internal/rag/test-connection",
            request,
        )
        response = RemoteTestConnectionResponse.model_validate(response_payload)
        return response.model_dump()


def _build_remote_index_request(
    spec: IndexRuntimeSpec,
    *,
    db: Session | None,
) -> RemoteIndexRequest:
    own_session = db is None
    if own_session:
        db = SessionLocal()
    try:
        source_file, file_extension = _get_attachment_source_metadata(
            db=db,
            attachment_id=spec.source.attachment_id,
        )
        return RemoteIndexRequest(
            knowledge_base_id=spec.knowledge_base_id,
            user_id=spec.caller_user_id or spec.index_owner_user_id,
            document_id=spec.document_id,
            attempt=RemoteIndexAttempt(
                generation=spec.generation,
                trigger_summary=spec.trigger_summary,
                trigger=spec.trigger,
            ),
            source_file=source_file,
            file_extension=file_extension,
            content_ref=build_content_ref_for_attachment(
                db=db,
                attachment_id=spec.source.attachment_id,
            ),
            authorized_resources=spec.authorized_resources,
        )
    finally:
        if own_session:
            db.rollback()
            db.close()


def _get_attachment_source_metadata(
    *,
    db: Session,
    attachment_id: int,
) -> tuple[str | None, str | None]:
    context = context_service.get_context_optional(
        db=db,
        context_id=attachment_id,
    )
    if context is None or context.context_type != ContextType.ATTACHMENT.value:
        return None, None

    return context.original_filename or None, context.file_extension or None
