# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise timeout recovery against the real broker, database and vector store."""

from datetime import timedelta

import httpx
from knowledge_deleted_content_visibility import snapshot_document_points
from knowledge_remote_index_support import (
    INTERNAL_SERVICE_TOKEN,
    _auth_headers,
    _check,
    _create_knowledge_base,
    _delete_knowledge_base,
    _document_row,
    _load_document_row,
)


def _assert_mutations_blocked(
    client: httpx.Client, token: str, kb_id: int, doc_id: int, target_id: int
) -> None:
    doc_url = f"/api/knowledge-documents/{doc_id}"
    for method, url, payload in (
        ("POST", f"{doc_url}/reindex", {"multimodal_analysis_prompt": "conflicting"}),
        ("PUT", f"{doc_url}/content", {"content": "Conflicting body"}),
        ("DELETE", doc_url, None),
        (
            "POST",
            f"/api/knowledge-bases/{kb_id}/transfer-documents",
            {"target_kb_id": target_id, "document_ids": [doc_id]},
        ),
    ):
        response = client.request(
            method, url, headers=_auth_headers(token), json=payload, timeout=5
        )
        _check(
            response.status_code == 409
            and response.json().get("error_code") == "document_index_in_progress",
            f"{method} {url} must reject an active index: {response.text}",
        )


def simulate_unreported_index_result(
    client: httpx.Client,
    token: str,
    kb_id: int,
    document_id: int,
    generation: int,
    resource_name: str,
) -> None:
    """Recreate the persisted state of an already written, unreported result."""
    from redis import Redis
    from sqlalchemy import update

    from app.core.config import settings
    from app.db.session import SessionLocal
    from app.db.timezone import database_datetime_now
    from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
    from app.tasks.knowledge_tasks import scan_stale_index_tasks
    from shared.knowledge_contracts.index_execution import index_heartbeat_key

    target = _create_knowledge_base(
        client, token, f"Recovery target {resource_name}", resource_name
    )
    target_id = int(target["id"])
    key = index_heartbeat_key(document_id, generation)
    attempt = update(KnowledgeDocument).where(
        KnowledgeDocument.id == document_id,
        KnowledgeDocument.index_generation == generation,
    )
    try:
        points = snapshot_document_points(kb_id, document_id)
        with Redis.from_url(settings.REDIS_URL, socket_timeout=5) as redis:
            redis.set(key, "e2e-runtime", ex=600)
            try:
                with SessionLocal() as db:
                    db.execute(
                        attempt.values(
                            index_status=DocumentIndexStatus.INDEXING,
                            updated_at=database_datetime_now()
                            - timedelta(
                                seconds=settings.KNOWLEDGE_INDEX_STALE_INDEXING_SECONDS
                                + 1
                            ),
                        )
                    )
                    db.commit()
                before = _load_document_row(document_id)
                scan_stale_index_tasks.delay().get(timeout=10)
                _check(
                    _load_document_row(document_id) == before,
                    "the stale scan changed an attempt with a live heartbeat",
                )
                _assert_mutations_blocked(client, token, kb_id, document_id, target_id)
                _document_row(client, token, kb_id, document_id)
                _check(
                    _load_document_row(document_id) == before
                    and snapshot_document_points(kb_id, document_id) == points,
                    "a rejected mutation changed the attempt or its index",
                )
            finally:
                redis.delete(key)

        scan_stale_index_tasks.delay().get(timeout=10)
        after = _document_row(client, token, kb_id, document_id)
        _check(
            after["index_generation"] == generation
            and after["index_status"] == "failed"
            and after["processing_error"]["code"] == "indexing_timeout",
            f"the scan must finish the existing generation: {after}",
        )
        _check(
            snapshot_document_points(kb_id, document_id) == points,
            "the scanner must preserve the already-written physical index",
        )
    finally:
        # Release the injected state if a check fails so fixture cleanup can run.
        with SessionLocal() as db:
            db.execute(
                attempt.where(
                    KnowledgeDocument.index_status == DocumentIndexStatus.INDEXING
                ).values(index_status=DocumentIndexStatus.FAILED)
            )
            db.commit()
        _delete_knowledge_base(client, token, target_id)


def assert_old_callback_rejected(
    client: httpx.Client, kb_id: int, document_id: int, old_generation: int
) -> None:
    before = _load_document_row(document_id)
    points = snapshot_document_points(kb_id, document_id)
    replay = client.post(
        "/api/internal/rag/index-result",
        headers=_auth_headers(INTERNAL_SERVICE_TOKEN),
        json={
            "knowledge_base_id": kb_id,
            "document_id": document_id,
            "generation": old_generation,
            "result": {"status": "success", "indexed_count": 99},
        },
        timeout=5,
    )
    _check(
        replay.status_code == 409
        and replay.json().get("detail") == "index_attempt_superseded",
        f"the previous callback must be rejected: {replay.text}",
    )
    _check(
        _load_document_row(document_id) == before
        and snapshot_document_points(kb_id, document_id) == points,
        "the previous callback changed the new generation or its physical index",
    )
