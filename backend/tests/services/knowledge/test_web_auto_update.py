# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
from datetime import datetime, timedelta, timezone
from threading import Event
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, DocumentStatus, KnowledgeDocument
from app.services.knowledge import web_refresh
from app.services.web_scraper.conditional_probe import WebProbe
from app.services.web_scraper.scraper_service import ScrapedContent
from app.tasks import web_auto_update_tasks


def test_scan_skips_deferred_documents_without_spending_dispatch_budget(
    test_db, test_user, monkeypatch
):
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="web-refresh",
        namespace="default",
        json={
            "spec": {
                "webAutoUpdateEnabled": True,
                "retrievalConfig": {
                    "retriever_name": "rag",
                    "embedding_config": {"model_name": "embedding"},
                },
            }
        },
        is_active=True,
    )
    test_db.add(kb)
    test_db.flush()
    future = datetime.now(timezone.utc) + timedelta(days=7)
    docs = [
        KnowledgeDocument(
            kind_id=kb.id,
            user_id=test_user.id,
            name=f"{idx}.md",
            source_type="web",
            file_extension="md",
            status=DocumentStatus.ENABLED,
            index_status=DocumentIndexStatus.SUCCESS,
            is_active=True,
            source_config={
                **({"url": "https://example.com"} if idx != 1 else {}),
                **(
                    {"web_auto_update": {"next_check_at": future.isoformat()}}
                    if idx == 0
                    else {}
                ),
            },
        )
        for idx in range(4)
    ]
    test_db.add_all(docs)
    test_db.commit()
    _, _, first_due, second_due = [doc.id for doc in docs]

    values = {}
    redis = MagicMock()
    redis.get.side_effect = values.get
    redis.set.side_effect = lambda key, value, *, ex: values.__setitem__(key, value)
    redis.delete.side_effect = lambda key: values.pop(key, None)
    dispatch = MagicMock()
    monkeypatch.setattr(
        web_auto_update_tasks.refresh_web_document_task, "apply_async", dispatch
    )
    monkeypatch.setattr(web_auto_update_tasks, "MAX_DISPATCHED", 1)
    monkeypatch.setattr(web_auto_update_tasks, "BATCH_SIZE", 3)

    assert web_auto_update_tasks._dispatch_due(test_db, redis) == 1
    assert dispatch.call_args.kwargs["args"][0] == first_due
    redis.set.assert_called_once_with(
        web_auto_update_tasks.CURSOR_KEY,
        f"{first_due}:{second_due}",
        ex=7 * 24 * 60 * 60,
    )
    assert web_auto_update_tasks._dispatch_due(test_db, redis) == 1
    assert dispatch.call_args.kwargs["args"][0] == second_due
    assert not values


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [403, 405, None, 304, 404, 410])
async def test_refresh_only_skips_browser_on_confirmed_probe_result(
    monkeypatch, status
):
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def lease(_key):
        yield

    redis = MagicMock()
    redis.exists.return_value = False
    service = MagicMock(scrape_url=AsyncMock(), close=AsyncMock())
    monkeypatch.setattr(web_refresh.distributed_lock, "_redis_client", redis)
    monkeypatch.setattr(web_refresh, "_lease", lease)
    monkeypatch.setattr(
        web_refresh, "probe_web_page", AsyncMock(return_value=WebProbe(status))
    )
    monkeypatch.setattr(web_refresh, "WebScraperService", lambda: service)

    result, scraped = await web_refresh._fetch(
        "https://example.com/page", auto=True, validators={}
    )

    assert result.status == status
    if status in {304, 404, 410}:
        assert scraped is None
        service.scrape_url.assert_not_awaited()
    else:
        service.scrape_url.assert_awaited_once()
        service.close.assert_awaited_once()


def test_setting_requires_retrieval_config_and_persists_on_read(test_db, test_user):
    from app.schemas.knowledge import KnowledgeBaseResponse, KnowledgeBaseUpdate
    from app.services.knowledge.knowledge_service import KnowledgeService

    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="web-setting",
        namespace="default",
        json={"spec": {"name": "Web settings"}},
        is_active=True,
    )
    test_db.add(kb)
    test_db.commit()
    disabled = KnowledgeBaseUpdate(web_auto_update_enabled=False)
    saved = KnowledgeService.update_knowledge_base(
        test_db, kb.id, test_user.id, disabled
    )
    assert saved.json["spec"]["webAutoUpdateEnabled"] is False
    assert KnowledgeBaseResponse.from_kind(saved).web_auto_update_enabled is False

    enabled = KnowledgeBaseUpdate(web_auto_update_enabled=True)
    with pytest.raises(ValueError, match="requires a retrieval configuration"):
        KnowledgeService.update_knowledge_base(test_db, kb.id, test_user.id, enabled)

    kb.json = {
        "spec": {"name": "Web settings", "retrievalConfig": {"retriever_name": "rag"}}
    }
    test_db.commit()
    with pytest.raises(ValueError, match="requires a retrieval configuration"):
        KnowledgeService.update_knowledge_base(test_db, kb.id, test_user.id, enabled)

    kb.json = {
        "spec": {
            "name": "Web settings",
            "retrievalConfig": {
                "retriever_name": "rag",
                "embedding_config": {"model_name": "embedding"},
            },
        }
    }
    test_db.commit()
    for data in (enabled, KnowledgeBaseUpdate(web_auto_update_enabled=False)):
        saved = KnowledgeService.update_knowledge_base(
            test_db, kb.id, test_user.id, data
        )
        assert (
            saved.json["spec"]["webAutoUpdateEnabled"] == data.web_auto_update_enabled
        )
        assert (
            KnowledgeBaseResponse.from_kind(saved).web_auto_update_enabled
            == data.web_auto_update_enabled
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("probe_status", [304, 404, 410])
async def test_auto_refresh_keeps_body_and_records_check_result(
    test_db, test_user, monkeypatch, probe_status
):
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def lease(_key):
        yield

    old_timestamp = datetime(2026, 1, 1)
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="web-check",
        namespace="default",
        is_active=True,
        json={
            "spec": {
                "retrievalConfig": {
                    "retriever_name": "rag",
                    "embedding_config": {"model_name": "embedding"},
                },
                "webAutoUpdateEnabled": True,
            }
        },
    )
    test_db.add(kb)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=kb.id,
        user_id=test_user.id,
        attachment_id=1,
        name="page.md",
        source_type="web",
        file_extension="md",
        file_size=8,
        updated_at=old_timestamp,
        status=DocumentStatus.ENABLED,
        index_status=DocumentIndexStatus.SUCCESS,
        is_active=True,
        source_config={"url": "https://example.com/page"},
    )
    test_db.add(document)
    test_db.commit()
    monkeypatch.setattr(web_refresh, "_lease", lease)
    monkeypatch.setattr(
        web_refresh, "_fetch", AsyncMock(return_value=(WebProbe(probe_status), None))
    )

    result = await web_refresh.refresh_web_page(
        test_db,
        document,
        kb,
        scheduled_at=datetime.now(timezone.utc),
        expected_generation=document.index_generation,
    )

    assert document.attachment_id == 1
    assert document.index_status == DocumentIndexStatus.SUCCESS
    check = document.source_config["web_auto_update"]
    if probe_status == 304:
        assert result["success"]
        assert document.updated_at == old_timestamp
        assert check["last_error"] is None
    else:
        assert result["error_code"] == f"HTTP_{probe_status}"
        assert check["last_error"] == result["error_code"]
        assert check["consecutive_failures"] == 1
        assert datetime.fromisoformat(check["next_check_at"]) - datetime.fromisoformat(
            check["last_checked_at"]
        ) >= timedelta(days=7)


@pytest.mark.asyncio
@pytest.mark.parametrize("mock_missing_host", [False, True])
async def test_check_page_rejects_url_without_hostname(monkeypatch, mock_missing_host):
    if mock_missing_host:
        monkeypatch.setattr(
            web_refresh.httpx, "URL", MagicMock(return_value=MagicMock(raw_host=None))
        )
    lease = MagicMock()
    monkeypatch.setattr(web_refresh, "_lease", lease)

    result = await web_refresh._check_page(
        "https:///page", {}, datetime.now(timezone.utc), auto=True
    )

    assert result == ("INVALID_URL", None, {})
    lease.assert_not_called()


def test_disabled_schedule_skips_scan_and_queued_refresh(monkeypatch):
    monkeypatch.setattr(
        web_auto_update_tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", False
    )
    lock = MagicMock()
    session = MagicMock()
    monkeypatch.setattr(web_auto_update_tasks.distributed_lock, "owned_lock", lock)
    monkeypatch.setattr(web_auto_update_tasks, "SessionLocal", session)

    assert web_auto_update_tasks.scan_web_documents.run() == 0
    assert (
        web_auto_update_tasks.refresh_web_document_task.run(
            123, 1, datetime.now(timezone.utc).isoformat()
        )
        == "skipped"
    )
    lock.assert_not_called()
    session.assert_not_called()


@pytest.mark.asyncio
async def test_cancelled_refresh_releases_lease_acquired_in_worker_thread(monkeypatch):
    lock = MagicMock()
    started = asyncio.Event()
    allow_acquire = Event()
    loop = asyncio.get_running_loop()

    def acquire(*, blocking):
        assert not blocking
        loop.call_soon_threadsafe(started.set)
        return allow_acquire.wait(2)

    lock.acquire.side_effect = acquire
    monkeypatch.setattr(
        web_refresh.distributed_lock, "owned_lock", lambda *args, **kwargs: lock
    )

    async def refresh():
        async with web_refresh._lease("example"):
            pytest.fail("A cancelled refresh must not use the lease")

    task = asyncio.create_task(refresh())
    try:
        await asyncio.wait_for(started.wait(), timeout=2)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
    finally:
        allow_acquire.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=2)
    lock.release.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("etag", [None, '"scraped-version"'])
async def test_web_check_uses_only_validators_from_scraped_response(monkeypatch, etag):
    url = "https://example.com/page"
    response = ScrapedContent(
        content="body",
        url=url,
        http_validators={"url": url, "etag": etag} if etag else None,
    )
    monkeypatch.setattr(
        web_refresh, "_fetch", AsyncMock(return_value=(WebProbe(200), response))
    )

    now = datetime.now(timezone.utc)
    error, content, metadata = await web_refresh._check_page(url, {}, now, auto=True)

    assert (error, content) == (None, b"body")
    assert metadata["_web_http_validators"] == (
        {"url": url, "etag": etag, "checked_at": now.isoformat()} if etag else None
    )
