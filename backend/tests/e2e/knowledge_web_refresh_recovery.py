# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Prove a failed web index replacement rebuilds the last searchable body."""

from __future__ import annotations

import time
import uuid
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from urllib.parse import urlsplit

import httpx
from knowledge_remote_index_support import (
    EMBEDDING_MODEL_URL,
    QDRANT_URL,
    _assert_records_reference_document,
    _auth_headers,
    _check,
    _create_document,
    _create_knowledge_base,
    _create_retrieval_resources,
    _delete_document,
    _delete_knowledge_base,
    _delete_retrieval_resources,
    _load_document_row,
    _log,
    _public_list_chunks,
    _runtime_query,
    _upload_attachment,
    _wait_for_index_status,
)

FAULT_TIMEOUT = 10
RECOVERY_TIMEOUT = 25


class QdrantWriteFailure:
    """Pause and reject one upsert while forwarding all other requests to Qdrant."""

    def __init__(self, upstream: str) -> None:
        self.upstream = upstream
        self.path: str | None = None
        self.replacement_delete: tuple[str, bytes] | None = None
        self.rejected_upsert: tuple[str, bytes] | None = None
        self.rejected_marker = b""
        self.retried = Event()
        self.attempted = Event()
        self.release = Event()

    @contextmanager
    def serve(self) -> Iterator[str]:
        fault = self
        with httpx.Client(
            base_url=self.upstream, timeout=FAULT_TIMEOUT, trust_env=False
        ) as qdrant:

            class Handler(BaseHTTPRequestHandler):
                def forward(self) -> None:
                    body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                    target = urlsplit(self.path)
                    if (
                        fault.path is not None
                        and self.command == "POST"
                        and target.path == fault.path + "/delete"
                        and fault.replacement_delete is None
                    ):
                        fault.replacement_delete = (self.path, body)
                    if (
                        self.command == "PUT"
                        and target.path == fault.path
                        and fault.rejected_marker in body
                    ):
                        if not fault.attempted.is_set():
                            fault.rejected_upsert = (self.path, body)
                            fault.attempted.set()
                            fault.release.wait(FAULT_TIMEOUT)
                            self.send_error(500, "Injected Qdrant upsert failure")
                            return
                        fault.retried.set()

                    content_type = self.headers.get("Content-Type")
                    response = qdrant.request(
                        self.command,
                        qdrant.base_url.copy_with(
                            path=target.path, query=target.query.encode("ascii") or None
                        ),
                        content=body,
                        headers={"Content-Type": content_type} if content_type else {},
                    )
                    self.send_response(response.status_code)
                    self.send_header(
                        "Content-Type",
                        response.headers.get("Content-Type", "application/json"),
                    )
                    self.send_header("Content-Length", str(len(response.content)))
                    self.end_headers()
                    self.wfile.write(response.content)

                do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = forward

                def log_message(self, *_args) -> None:
                    pass

            with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    yield f"http://127.0.0.1:{server.server_port}"
                finally:
                    self.release.set()
                    server.shutdown()
                    thread.join()


def _stage_refresh(document_id: int, content: bytes) -> None:
    from app.db.session import SessionLocal
    from app.models.kind import Kind
    from app.models.knowledge import KnowledgeDocument
    from app.models.user import User
    from app.services.knowledge.web_refresh import stage_and_enqueue_web_refresh

    with SessionLocal() as db:
        document = db.get(KnowledgeDocument, document_id)
        # The uploaded file provides the previous body a web import would retain.
        document.source_type = "web"
        document.source_config = {
            **(document.source_config or {}),
            "url": "https://example.com/",
        }
        db.commit()
        kb = db.get(Kind, document.kind_id)
        owner = db.get(User, document.user_id)
        decision = stage_and_enqueue_web_refresh(db, document, kb, owner, content)
        _check(
            decision == "scheduled", f"web index replacement was not queued: {decision}"
        )


def _assert_web_refresh_recovers(
    fault: QdrantWriteFailure,
    client: httpx.Client,
    token: str,
    knowledge_base_id: int,
    document_id: int,
    resource_name: str,
    owner_user_id: int,
    original_body: str,
    old_marker: str,
    failed_marker: str,
) -> None:
    initial = _load_document_row(document_id)

    def search() -> list[dict]:
        response = _runtime_query(
            knowledge_base_id, document_id, resource_name, owner_user_id, original_body
        )
        _check(response.status_code == 200, f"scoped retrieval failed: {response.text}")
        records = response.json()["records"]
        _check(
            all(failed_marker not in record["content"] for record in records),
            f"the failed body became searchable: {records}",
        )
        return records

    _assert_records_reference_document(
        search(), knowledge_base_id, document_id, old_marker
    )
    collection = f"wegent_kb_{knowledge_base_id}"
    fault.rejected_marker = failed_marker.encode()
    fault.path = f"/collections/{collection}/points"
    _stage_refresh(document_id, f"# Updated web page\n\n{failed_marker}\n".encode())
    try:
        _check(fault.attempted.wait(FAULT_TIMEOUT), "the new body never reached Qdrant")
        count = httpx.post(
            f"{fault.upstream}/collections/{collection}/points/count",
            json={"exact": True},
            timeout=FAULT_TIMEOUT,
            trust_env=False,
        )
        count.raise_for_status()
        _check(count.json()["result"]["count"] == 0, "Qdrant still holds old vectors")
        _check(
            not search(), "the document remained searchable after deleting its vectors"
        )
        _check(
            _load_document_row(document_id)["attachment_id"]
            == initial["attachment_id"],
            "The queued candidate replaced the public body before index completion",
        )
        _log(
            f"web document {document_id} had no vectors or search hits at the failed write"
        )
        _assert_partial_write_is_private(
            fault, client, token, knowledge_base_id, failed_marker
        )
    finally:
        fault.release.set()

    start = time.monotonic()
    last_row = initial
    while time.monotonic() - start < RECOVERY_TIMEOUT:
        records = search()
        last_row = _load_document_row(document_id)
        if (
            last_row["index_generation"] == initial["index_generation"] + 2
            and last_row["index_status"] == "success"
            and records
        ):
            _assert_records_reference_document(
                records, knowledge_base_id, document_id, old_marker
            )
            _check(
                last_row["attachment_id"] == initial["attachment_id"],
                f"recovery did not restore the old attachment: {last_row}",
            )
            _check(
                not fault.retried.is_set(), "the rejected body was sent to Qdrant again"
            )
            _check(
                fault.replacement_delete is not None,
                "No replacement delete was captured",
            )
            path, body = fault.replacement_delete
            replay = httpx.post(
                f"{fault.upstream}{path}",
                content=body,
                headers={"Content-Type": "application/json"},
                timeout=FAULT_TIMEOUT,
                trust_env=False,
            )
            replay.raise_for_status()
            _assert_records_reference_document(
                search(), knowledge_base_id, document_id, old_marker
            )
            _check(
                fault.rejected_upsert is not None, "No replacement upsert was captured"
            )
            path, body = fault.rejected_upsert
            late_write = httpx.put(
                f"{fault.upstream}{path}",
                content=body,
                headers={"Content-Type": "application/json"},
                timeout=FAULT_TIMEOUT,
                trust_env=False,
            )
            late_write.raise_for_status()
            _assert_records_reference_document(
                search(), knowledge_base_id, document_id, old_marker
            )
            _log(
                f"web document {document_id} restored its old body "
                f"{time.monotonic() - start:.3f}s after releasing the failed write"
            )
            return
        time.sleep(0.1)
    raise AssertionError(f"web document {document_id} did not recover: {last_row}")


def _assert_partial_write_is_private(
    fault: QdrantWriteFailure,
    client: httpx.Client,
    token: str,
    knowledge_base_id: int,
    failed_marker: str,
) -> None:
    _check(fault.rejected_upsert is not None, "No replacement upsert was captured")
    path, body = fault.rejected_upsert
    landed = httpx.put(
        f"{fault.upstream}{path}",
        content=body,
        headers={"Content-Type": "application/json"},
        timeout=FAULT_TIMEOUT,
        trust_env=False,
    )
    landed.raise_for_status()
    response = _public_list_chunks(client, token, knowledge_base_id)
    response.raise_for_status()
    _check(
        all(failed_marker not in item["content"] for item in response.json()["items"]),
        "The chunk list returned the partially written candidate",
    )


def _assert_legacy_web_index_can_be_reenabled(
    client: httpx.Client,
    token: str,
    kb_id: int,
    document_id: int,
    resource_name: str,
    owner_user_id: int,
    marker: str,
) -> None:
    from app.db.session import SessionLocal
    from app.models.knowledge import DocumentStatus, KnowledgeDocument

    before = _load_document_row(document_id)
    with SessionLocal() as db:
        document = db.get(KnowledgeDocument, document_id)
        # Reproduce metadata left by the earlier refresh callback. Qdrant retains
        # the real index created by the recovery scenario.
        document.status = DocumentStatus.DISABLED
        document.is_active = False
        db.commit()

    response = client.put(
        f"/api/knowledge-documents/{document_id}",
        headers=_auth_headers(token),
        json={"status": "enabled"},
    )
    response.raise_for_status()
    result = _runtime_query(kb_id, document_id, resource_name, owner_user_id, marker)
    result.raise_for_status()
    _assert_records_reference_document(
        result.json()["records"], kb_id, document_id, marker
    )
    _check(
        _load_document_row(document_id)["index_generation"]
        == before["index_generation"],
        "Re-enabling an indexed web document must reuse the completed index",
    )


def run_web_refresh_recovery(
    client: httpx.Client, token: str, owner_user_id: int
) -> None:
    suffix = uuid.uuid4().hex[:10]
    name = f"e2e-web-refresh-{suffix}"
    old_marker = f"WEGENT-WEB-OLD-{suffix}"
    failed_marker = f"WEGENT-WEB-FAILED-{suffix}"
    fault = QdrantWriteFailure(QDRANT_URL)
    with fault.serve() as storage_url, ExitStack() as cleanup:
        _create_retrieval_resources(
            client,
            token,
            name,
            embedding_url=EMBEDDING_MODEL_URL,
            storage_url=storage_url,
        )
        cleanup.callback(_delete_retrieval_resources, client, token, name)
        kb = _create_knowledge_base(client, token, name, name)
        kb_id = int(kb["id"])
        cleanup.callback(_delete_knowledge_base, client, token, kb_id)
        attachment_id, original_body = _upload_attachment(client, token, old_marker)
        document = _create_document(client, token, kb_id, attachment_id)
        document_id = int(document["id"])
        cleanup.callback(_delete_document, client, token, document_id)
        _wait_for_index_status(client, token, kb_id, document_id, "success")
        _assert_web_refresh_recovers(
            fault,
            client,
            token,
            kb_id,
            document_id,
            name,
            owner_user_id,
            original_body,
            old_marker,
            failed_marker,
        )
        _assert_legacy_web_index_can_be_reenabled(
            client, token, kb_id, document_id, name, owner_user_id, old_marker
        )
