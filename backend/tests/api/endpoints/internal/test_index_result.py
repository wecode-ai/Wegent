# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import AsyncMock, MagicMock

from app.core.config import settings
from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, DocumentStatus, KnowledgeDocument


def test_index_result_commits_current_generation_once(
    test_client, test_db, monkeypatch
):
    monkeypatch.setattr(settings, "INTERNAL_SERVICE_TOKEN", "runtime-test-token")
    monkeypatch.setattr(settings, "CHUNK_STORAGE_ENABLED", False)
    monkeypatch.setattr(settings, "SUMMARY_ENABLED", True)
    clear_heartbeat = AsyncMock()
    monkeypatch.setattr("app.core.cache.cache_manager.delete", clear_heartbeat)
    summary = MagicMock()
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.generate_document_summary_task.delay", summary
    )
    kb = Kind(
        kind="KnowledgeBase",
        name="callback-kb",
        namespace="default",
        user_id=42,
        is_active=True,
        json={"spec": {"summaryEnabled": True}},
    )
    test_db.add(kb)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=kb.id,
        user_id=42,
        name="Release notes",
        file_extension="md",
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    test_db.add(document)
    test_db.commit()
    body = {
        "knowledge_base_id": kb.id,
        "document_id": document.id,
        "generation": 3,
        "summary": {"user_id": 42, "user_name": "tester"},
        "result": {
            "status": "success",
            "indexed_count": 2,
            "chunks_data": {"splitter_subtype": "qa", "qa_pair_count": 2},
        },
    }
    path = "/api/internal/rag/index-result"
    headers = {"Authorization": "Bearer runtime-test-token"}

    assert test_client.post(path, json=body).status_code == 401
    assert (
        test_client.post(
            path, json={**body, "generation": 2}, headers=headers
        ).status_code
        == 409
    )
    assert test_client.post(path, json=body, headers=headers).json() == {
        "status": "applied"
    }
    body["result"]["chunks_data"]["qa_pair_count"] = 91
    assert test_client.post(path, json=body, headers=headers).json() == {
        "status": "duplicate"
    }

    test_db.refresh(document)
    assert document.index_status == DocumentIndexStatus.SUCCESS
    assert document.index_generation == 3
    assert document.chunks == {"splitter_subtype": "qa", "qa_pair_count": 2}
    assert document.status == DocumentStatus.ENABLED
    assert clear_heartbeat.await_count == 2
    clear_heartbeat.assert_awaited_with(f"knowledge:index:heartbeat:{document.id}:3")
    summary.assert_called_once_with(
        document_id=document.id, user_id=42, user_name="tester"
    )


def test_failed_refresh_replay_preserves_disabled_document(
    test_client, test_db, monkeypatch
):
    from app.services.knowledge.external_refresh_snapshot import (
        capture_external_refresh_snapshot,
    )

    monkeypatch.setattr(settings, "INTERNAL_SERVICE_TOKEN", "runtime-test-token")
    monkeypatch.setattr("app.core.cache.cache_manager.delete", AsyncMock())
    monkeypatch.setattr(
        "app.services.knowledge.attachment_cleanup.delete_attachment_best_effort",
        MagicMock(),
    )
    document = KnowledgeDocument(
        kind_id=7,
        user_id=42,
        name="Previously indexed",
        source_type="external",
        file_extension="md",
        attachment_id=44,
        chunks={"splitter_subtype": "qa", "qa_pair_count": 5},
        is_active=True,
        status=DocumentStatus.ENABLED,
        index_status=DocumentIndexStatus.SUCCESS,
        index_generation=3,
    )
    test_db.add(document)
    test_db.flush()
    capture_external_refresh_snapshot(
        document, generation=3, previous_index_status=DocumentIndexStatus.SUCCESS
    )
    document.index_status = DocumentIndexStatus.INDEXING
    document.status = DocumentStatus.DISABLED
    document.attachment_id = 45
    test_db.commit()
    body = {
        "knowledge_base_id": 7,
        "document_id": document.id,
        "generation": 3,
        "result": {"status": "failed", "error_code": "indexing_failed"},
    }
    path = "/api/internal/rag/index-result"
    headers = {"Authorization": "Bearer runtime-test-token"}

    assert test_client.post(path, json=body, headers=headers).json() == {
        "status": "applied"
    }
    assert test_client.post(path, json=body, headers=headers).json() == {
        "status": "duplicate"
    }
    test_db.refresh(document)
    assert document.index_status == DocumentIndexStatus.SUCCESS
    assert document.status == DocumentStatus.DISABLED
    assert document.attachment_id == 44
    assert document.chunks == {"splitter_subtype": "qa", "qa_pair_count": 5}
