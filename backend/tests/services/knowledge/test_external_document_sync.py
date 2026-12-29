# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for provider-neutral daily external document synchronization."""

import asyncio
import logging
from contextlib import contextmanager
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.knowledge import (
    DocumentIndexStatus,
    KnowledgeDocument,
    KnowledgeDocumentExternalSource,
)
from app.models.user import User
from app.services.knowledge.external_document_sync import (
    ConnectionSyncReport,
    ExternalDocumentSyncModule,
    PendingExternalRefresh,
    RefreshExecutionResult,
    SyncReport,
)
from app.services.knowledge.external_sync_providers import (
    PreparedExternalSyncBatch,
    RemoteDocumentState,
)


def _provider(states: dict[int, RemoteDocumentState]) -> SimpleNamespace:
    def prepare(_db, candidates):
        return PreparedExternalSyncBatch(
            payload=tuple(candidates),
            connection_names={
                (
                    candidate.owner_user_id,
                    candidate.locator.connection_id,
                ): "Primary Wiki"
                for candidate in candidates
            },
        )

    return SimpleNamespace(
        prepare_remote_inspection=prepare,
        inspect_remote_states=AsyncMock(return_value=states),
    )


def _create_synced_document(
    db: Session, user: User, *, remote_version: str
) -> KnowledgeDocument:
    kb = Kind(
        user_id=user.id,
        kind="KnowledgeBase",
        name=f"sync-kb-{user.id}",
        namespace="default",
        json={"spec": {"name": "Sync KB"}},
        created_at=datetime.now(),
        updated_at=datetime.now(),
    )
    db.add(kb)
    db.flush()
    document = KnowledgeDocument(
        kind_id=kb.id,
        attachment_id=0,
        name="Wiki Runbook",
        file_extension="md",
        file_size=100,
        user_id=user.id,
        is_active=True,
        status="enabled",
        source_type="external",
        index_status=DocumentIndexStatus.SUCCESS,
        source_config={
            "external": {
                "provider": "wiki",
                "title": "Wiki Runbook",
                "sync": {
                    "enabled": True,
                    "connection_id": "conn-primary",
                    "resource_id": "42",
                    "observed_version": remote_version,
                    "content_version": remote_version,
                    "indexed_version": remote_version,
                },
            }
        },
        external_source=KnowledgeDocumentExternalSource(
            kind_id=kb.id,
            external_provider="wiki",
            external_resource_id="v1:conn-primary:42",
        ),
    )
    db.add(document)
    db.commit()
    db.refresh(document)
    return document


@pytest.mark.asyncio
async def test_daily_sync_skips_unchanged_indexed_document(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = _create_synced_document(
        test_db, test_user, remote_version="2026-09-06T01:00:00Z"
    )
    external = document.external_source_config
    sync = dict(external["sync"])
    sync["last_error_code"] = "external_source_missing"
    document.update_external_source_config(
        status="inaccessible",
        last_error="Wiki 源文档不存在",
        sync=sync,
    )
    test_db.commit()
    provider = _provider(
        {
            document.id: RemoteDocumentState(
                True,
                "2026-09-06T01:00:00Z",
                metadata={"title": "Wiki Runbook"},
            )
        }
    )
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync.get_external_sync_provider",
        lambda provider_id: provider if provider_id == "wiki" else None,
    )
    cache_get = AsyncMock(return_value=0)
    cache_set = AsyncMock()
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync.cache_manager.get", cache_get
    )
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync.cache_manager.set", cache_set
    )
    prepare_refresh = MagicMock()
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync."
        "external_document_import_service.prepare_source_refresh",
        prepare_refresh,
    )

    report = await ExternalDocumentSyncModule().run_daily_sync(test_db, scan_limit=100)

    assert report.eligible == 1
    assert report.unchanged == 1
    assert report.refreshed == 0
    prepare_refresh.assert_not_called()
    assert cache_set.await_count == 2
    document = test_db.get(KnowledgeDocument, document.id)
    assert document is not None
    external = document.external_source_config
    assert external["status"] == "accessible"
    assert "last_error" not in external
    assert "last_error_code" not in external["sync"]


@pytest.mark.asyncio
async def test_daily_sync_does_not_count_a_rejected_refresh_as_queued(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = _create_synced_document(test_db, test_user, remote_version="v1")
    provider = _provider({document.id: RemoteDocumentState(True, "v2")})
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync.get_external_sync_provider",
        lambda provider_id: provider if provider_id == "wiki" else None,
    )
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync.cache_manager.get",
        AsyncMock(return_value=0),
    )
    monkeypatch.setattr(
        "app.services.knowledge.external_document_sync.cache_manager.set", AsyncMock()
    )
    execute_refresh = AsyncMock(
        return_value=RefreshExecutionResult(started=False, failed=False)
    )
    sync_module = ExternalDocumentSyncModule()
    monkeypatch.setattr(sync_module, "_execute_refresh", execute_refresh)

    report = await sync_module.run_daily_sync(test_db, scan_limit=100)

    summary = next(iter(report.connection_summaries.values()))
    assert report.updates_detected == 1
    assert report.refreshed == 0
    assert report.skipped == 1
    assert summary.refresh_queued == 0
    assert summary.skipped == 1
    execute_refresh.assert_awaited_once()
