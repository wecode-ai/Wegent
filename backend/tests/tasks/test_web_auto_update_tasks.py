# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
from contextlib import nullcontext
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from celery.exceptions import Retry

from app.core.exceptions import ValidationException
from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, DocumentStatus, KnowledgeDocument
from app.models.subtask_context import ContextType, SubtaskContext
from app.models.user import User
from app.schemas.knowledge import (
    KnowledgeBaseResponse,
    KnowledgeBaseUpdate,
    KnowledgeDocumentCreate,
    KnowledgeDocumentResponse,
    KnowledgeDocumentUpdate,
)
from app.services.knowledge.external_refresh_snapshot import (
    EXTERNAL_REFRESH_SNAPSHOT_KEY,
)
from app.services.knowledge.index_state_machine import (
    mark_document_index_failed,
    mark_document_index_started,
    mark_document_index_succeeded,
    update_running_index,
)
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.orchestrator import knowledge_orchestrator
from app.services.knowledge.web_refresh import CHECK_KEY
from app.services.rag.direct_injection import (
    get_original_documents_from_knowledge_base,
)
from app.tasks import knowledge_tasks
from app.tasks import web_auto_update_tasks as tasks
from shared.knowledge_contracts.retrieval_scope import (
    INDEX_GENERATION_GUARD_KEY,
    INDEX_SERVED_GENERATION_KEY,
)


@pytest.fixture
def web_document(test_db, test_user):
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="web-refresh",
        namespace="default",
        json={
            "spec": {
                "name": "Web refresh",
                "webAutoUpdateEnabled": True,
                "retrievalConfig": {
                    "retriever_name": "test-retriever",
                    "embedding_config": {"model_name": "test-embedding"},
                },
            }
        },
    )
    test_db.add(kb)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=kb.id,
        attachment_id=111,
        name="Imported page",
        file_extension="md",
        file_size=8,
        user_id=test_user.id,
        is_active=True,
        status=DocumentStatus.ENABLED,
        source_type="web",
        source_config={"url": "https://example.com/page"},
        index_status=DocumentIndexStatus.SUCCESS,
        index_generation=1,
    )
    test_db.add(document)
    test_db.commit()
    return document


@pytest.mark.parametrize(
    ("result", "expected"),
    [
        (
            SimpleNamespace(success=True, content="old body", error_code=None),
            "unchanged",
        ),
        (
            SimpleNamespace(success=False, content=None, error_code="fetch_failed"),
            "fetch_failed",
        ),
    ],
)
def test_no_index_mutation_on_failed_or_unchanged_fetch(
    test_db, web_document, monkeypatch, result, expected
):
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(test_db))
    monkeypatch.setattr(
        tasks, "_update_context", Mock(return_value=(object(), object()))
    )
    monkeypatch.setattr(tasks, "_fetch", AsyncMock(return_value=result))
    monkeypatch.setattr(
        tasks.context_service, "get_context", Mock(return_value=object())
    )
    monkeypatch.setattr(
        tasks.context_service,
        "get_attachment_binary_data",
        Mock(return_value=b"old body"),
    )
    stage = Mock()
    monkeypatch.setattr(tasks, "stage_and_enqueue_web_refresh", stage)

    assert tasks.refresh_web_document_task.run(web_document.id, 1) == expected
    test_db.refresh(web_document)
    stage.assert_not_called()
    assert web_document.attachment_id == 111
    assert web_document.index_generation == 1
    assert web_document.index_status == DocumentIndexStatus.SUCCESS
    assert web_document.is_active
    check = web_document.source_config[CHECK_KEY]
    assert check["last_checked_at"]
    assert check["last_error"] == (None if expected == "unchanged" else expected)


@pytest.mark.parametrize("replacement_started", [False, True])
def test_failed_refresh_restores_body_and_only_rebuilds_after_index_replacement(
    test_db, test_user, web_document, monkeypatch, replacement_started
):
    enqueue = Mock(return_value={"scheduled": True})
    monkeypatch.setattr(
        "app.services.knowledge.orchestrator.knowledge_orchestrator._schedule_indexing_celery",
        enqueue,
    )
    monkeypatch.setattr(
        tasks.context_service,
        "upload_attachment",
        Mock(return_value=(SimpleNamespace(id=222), None)),
    )
    cleanup = Mock()
    monkeypatch.setattr(
        "app.services.knowledge.attachment_cleanup.mark_attachments_for_orphan_cleanup",
        cleanup,
    )
    recover = Mock()
    monkeypatch.setattr(tasks, "enqueue_web_index_recovery", recover)
    kb = test_db.get(Kind, web_document.kind_id)

    assert (
        tasks.stage_and_enqueue_web_refresh(
            test_db, web_document, kb, test_user, b"new body"
        )
        == "scheduled"
    )
    assert web_document.attachment_id == 111
    assert enqueue.call_args.kwargs["staged_web_attachment_id"] == 222
    assert enqueue.call_args.kwargs["prepared_index"].generation == 2
    assert web_document.is_active
    assert mark_document_index_started(test_db, web_document.id, 2).should_execute
    if replacement_started:
        assert (
            update_running_index(
                test_db, web_document.id, 2, "replace", generation_supported=True
            )
            == "active"
        )

    assert mark_document_index_failed(test_db, web_document.id, 2)
    test_db.refresh(web_document)
    assert web_document.attachment_id == 111
    assert "_pending_external_refresh" not in web_document.source_config
    assert web_document.is_active is not replacement_started
    cleanup.assert_called_once_with(test_db, {222})
    if replacement_started:
        assert web_document.index_status == DocumentIndexStatus.FAILED
        recover.assert_called_once_with(web_document.id, 2)
        monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(test_db))
        monkeypatch.setattr(
            tasks, "_update_context", Mock(return_value=(kb, test_user))
        )
        assert tasks.recover_web_index_task.run(web_document.id, 2) == "scheduled"
        assert enqueue.call_args.args[2].attachment_id == 111
        assert enqueue.call_args.kwargs["expected_generation"] == 2
    else:
        assert web_document.index_status == DocumentIndexStatus.SUCCESS
        recover.assert_not_called()
    assert not mark_document_index_failed(test_db, web_document.id, 2)


@pytest.mark.asyncio
@pytest.mark.parametrize("index_success", [False, True])
async def test_web_refresh_direct_injection_only_reads_published_body(
    test_db, test_user, web_document, monkeypatch, index_success
):
    for attachment_id, body in [(111, "previous body"), (222, "replacement body")]:
        test_db.add(
            SubtaskContext(
                id=attachment_id,
                user_id=test_user.id,
                context_type=ContextType.ATTACHMENT.value,
                name="page.md",
                extracted_text=body,
                text_length=len(body),
            )
        )
    test_db.commit()
    candidate = test_db.get(SubtaskContext, 222)
    kb = test_db.get(Kind, web_document.kind_id)
    monkeypatch.setattr(
        tasks.context_service, "upload_attachment", Mock(return_value=(candidate, None))
    )
    deliver = Mock(return_value=Mock(id="job"))
    monkeypatch.setattr(knowledge_tasks.index_document_task, "delay", deliver)

    assert (
        tasks.stage_and_enqueue_web_refresh(
            test_db, web_document, kb, test_user, b"replacement body"
        )
        == "scheduled"
    )
    assert deliver.call_args.kwargs["attachment_id"] == candidate.id
    document_response = KnowledgeDocumentResponse.model_validate(web_document)
    assert document_response.attachment_id == 111
    assert EXTERNAL_REFRESH_SNAPSHOT_KEY not in document_response.source_config
    records = await get_original_documents_from_knowledge_base([kb.id], test_db)
    assert [record["content"] for record in records] == ["previous body"]

    assert mark_document_index_started(test_db, web_document.id, 2).should_execute
    if index_success:
        assert mark_document_index_succeeded(test_db, web_document.id, 2)
    else:
        assert mark_document_index_failed(test_db, web_document.id, 2)
    records = await get_original_documents_from_knowledge_base([kb.id], test_db)
    assert [record["content"] for record in records] == [
        "replacement body" if index_success else "previous body"
    ]


def test_switch_round_trips_through_knowledge_base_update(
    test_db, test_user, web_document
):
    kb = KnowledgeService.update_knowledge_base(
        test_db,
        web_document.kind_id,
        test_user.id,
        KnowledgeBaseUpdate(
            web_auto_update_enabled=False, dingtalk_auto_sync_enabled=True
        ),
    )
    assert kb is not None
    assert kb.json["spec"]["dingtalkAutoSyncEnabled"] is True
    assert KnowledgeBaseResponse.from_kind(kb).web_auto_update_enabled is False

    kb = KnowledgeService.update_knowledge_base(
        test_db,
        web_document.kind_id,
        test_user.id,
        KnowledgeBaseUpdate(web_auto_update_enabled=True),
    )
    assert kb is not None
    assert kb.json["spec"]["dingtalkAutoSyncEnabled"] is True
    assert KnowledgeBaseResponse.from_kind(kb).web_auto_update_enabled is True


@pytest.mark.parametrize("replacement_failed", [False, True])
def test_web_index_completion_preserves_user_disable(
    test_db, test_user, web_document, monkeypatch, replacement_failed
):
    kb = test_db.get(Kind, web_document.kind_id)
    monkeypatch.setattr(
        tasks.context_service,
        "upload_attachment",
        Mock(return_value=(SimpleNamespace(id=222), None)),
    )
    monkeypatch.setattr(
        knowledge_tasks.index_document_task, "delay", Mock(return_value=Mock(id="job"))
    )
    monkeypatch.setattr(tasks.recover_web_index_task, "delay", Mock())
    monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(test_db))
    assert (
        tasks.stage_and_enqueue_web_refresh(
            test_db, web_document, kb, test_user, b"new"
        )
        == "scheduled"
    )
    assert mark_document_index_started(test_db, web_document.id, 2).should_execute
    generation = 2
    if replacement_failed:
        assert (
            update_running_index(
                test_db, web_document.id, 2, "replace", generation_supported=True
            )
            == "active"
        )
        assert mark_document_index_failed(test_db, web_document.id, 2)
        generation = 3
        assert tasks.recover_web_index_task.run(web_document.id, 2) == "scheduled"
        assert mark_document_index_started(test_db, web_document.id, 3).should_execute

    KnowledgeService.update_document(
        test_db,
        web_document.id,
        test_user.id,
        KnowledgeDocumentUpdate(status="disabled"),
    )
    assert mark_document_index_succeeded(test_db, web_document.id, generation)
    test_db.refresh(web_document)
    assert web_document.status == DocumentStatus.DISABLED
    assert web_document.is_active
    KnowledgeService.update_document(
        test_db,
        web_document.id,
        test_user.id,
        KnowledgeDocumentUpdate(status="enabled"),
    )
    assert web_document.status == DocumentStatus.ENABLED
    assert web_document.is_active


def test_lost_recovery_publication_is_reconciled(
    test_db, test_user, web_document, monkeypatch
):
    kb = test_db.get(Kind, web_document.kind_id)
    monkeypatch.setattr(
        tasks.context_service,
        "upload_attachment",
        Mock(return_value=(SimpleNamespace(id=222), None)),
    )
    index_delivery = Mock(
        side_effect=[
            Mock(id="refresh"),
            OSError("broker unavailable"),
            Mock(id="recovery"),
        ]
    )
    monkeypatch.setattr(knowledge_tasks.index_document_task, "delay", index_delivery)
    deliveries = Mock(side_effect=[OSError("broker unavailable"), None, None])
    monkeypatch.setattr(tasks.recover_web_index_task, "delay", deliveries)
    monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(test_db))
    monkeypatch.setattr(knowledge_tasks, "SessionLocal", lambda: nullcontext(test_db))
    assert (
        tasks.stage_and_enqueue_web_refresh(
            test_db, web_document, kb, test_user, b"new"
        )
        == "scheduled"
    )
    assert mark_document_index_started(test_db, web_document.id, 2).should_execute
    assert (
        update_running_index(test_db, web_document.id, 2, "replace")
        == "index_generation_unsupported"
    )
    assert web_document.is_active
    assert (
        update_running_index(
            test_db, web_document.id, 2, "replace", generation_supported=True
        )
        == "active"
    )
    assert mark_document_index_failed(test_db, web_document.id, 2)
    assert web_document.attachment_id == 111
    assert web_document.index_status == DocumentIndexStatus.FAILED
    assert deliveries.call_count == 1

    knowledge_tasks.scan_stale_index_tasks.run()

    assert deliveries.call_count == 2
    deliveries.assert_called_with(web_document.id, 2)
    with pytest.raises(OSError, match="broker unavailable"):
        tasks.recover_web_index_task.run(web_document.id, 2)
    assert web_document.index_status == DocumentIndexStatus.FAILED
    assert web_document.index_generation == 3

    KnowledgeService.update_document(
        test_db,
        web_document.id,
        test_user.id,
        KnowledgeDocumentUpdate(status="disabled"),
    )
    knowledge_tasks.scan_stale_index_tasks.run()
    assert deliveries.call_count == 2
    KnowledgeService.update_document(
        test_db,
        web_document.id,
        test_user.id,
        KnowledgeDocumentUpdate(status="enabled"),
    )
    knowledge_tasks.scan_stale_index_tasks.run()
    assert deliveries.call_count == 3
    deliveries.assert_called_with(web_document.id, 3)

    assert tasks.recover_web_index_task.run(web_document.id, 2) == "stale"
    assert tasks.recover_web_index_task.run(web_document.id, 3) == "scheduled"
    assert mark_document_index_started(test_db, web_document.id, 4).should_execute
    assert mark_document_index_succeeded(test_db, web_document.id, 4)
    assert web_document.attachment_id == 111
    assert web_document.is_active
    assert tasks.WEB_INDEX_RECOVERY_ATTACHMENT_KEY not in web_document.source_config
    assert web_document.source_config[INDEX_SERVED_GENERATION_KEY] == 4


def test_document_creation_discards_server_owned_recovery_marker(
    test_db, test_user, web_document
):
    document = KnowledgeService.create_document(
        test_db,
        web_document.kind_id,
        test_user.id,
        KnowledgeDocumentCreate(
            name="Uploaded web page",
            source_type="web",
            attachment_id=111,
            file_extension="md",
            source_config={
                "url": "https://example.com/import",
                tasks.WEB_INDEX_RECOVERY_ATTACHMENT_KEY: 111,
                INDEX_GENERATION_GUARD_KEY: True,
                INDEX_SERVED_GENERATION_KEY: 2,
                EXTERNAL_REFRESH_SNAPSHOT_KEY: {"staged_attachment_id": 111},
            },
        ),
    )
    assert document.source_config == {"url": "https://example.com/import"}


def test_domain_contention_can_defer_after_eight_attempts(
    test_db, web_document, monkeypatch
):
    task = tasks.refresh_web_document_task
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(test_db))
    monkeypatch.setattr(tasks, "_fetch", AsyncMock(side_effect=tasks.DomainBusy))
    read_attachment = Mock(return_value=b"old")
    monkeypatch.setattr(tasks.context_service, "get_context", Mock())
    monkeypatch.setattr(
        tasks.context_service, "get_attachment_binary_data", read_attachment
    )
    publish_retry = Mock()
    monkeypatch.setattr(
        task, "signature_from_request", Mock(return_value=publish_retry)
    )

    task.push_request(retries=8, called_directly=False, is_eager=False)
    try:
        with pytest.raises(Retry) as retry:
            task.run(web_document.id, 1)
    finally:
        task.pop_request()

    publish_retry.apply_async.assert_called_once()
    assert 0 < retry.value.when
    assert (
        retry.value.when + tasks.FETCH_TIMEOUT + tasks.CRAWLER_CLOSE_TIMEOUT
        < tasks.settings.CELERY_BROKER_VISIBILITY_TIMEOUT
    )
    read_attachment.assert_not_called()
    assert web_document.index_generation == 1


def test_recovery_batch_is_bounded_and_rotates_while_web_refresh_is_off(
    test_db, web_document, monkeypatch
):
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", False)
    monkeypatch.setattr(knowledge_tasks, "WEB_INDEX_RECOVERY_BATCH_SIZE", 1)
    monkeypatch.setattr(knowledge_tasks, "SessionLocal", lambda: nullcontext(test_db))
    publish = Mock(return_value=True)
    monkeypatch.setattr(tasks, "enqueue_web_index_recovery", publish)

    marker = {tasks.WEB_INDEX_RECOVERY_ATTACHMENT_KEY: web_document.attachment_id}
    older = datetime(2023, 1, 1)
    web_document.source_config = marker
    web_document.index_status = DocumentIndexStatus.FAILED
    web_document.updated_at = older
    next_document = KnowledgeDocument(
        kind_id=web_document.kind_id,
        attachment_id=web_document.attachment_id,
        name="Second pending recovery",
        file_extension="md",
        user_id=web_document.user_id,
        source_type="web",
        status=DocumentStatus.ENABLED,
        index_status=DocumentIndexStatus.FAILED,
        source_config=marker,
        updated_at=datetime(2023, 1, 2),
    )
    test_db.add(next_document)
    test_db.commit()

    knowledge_tasks.scan_stale_index_tasks.run()
    publish.assert_called_once_with(web_document.id, web_document.index_generation)
    publish.reset_mock()
    knowledge_tasks.scan_stale_index_tasks.run()
    publish.assert_called_once_with(next_document.id, next_document.index_generation)


def test_web_auto_update_requires_retrieval_config(test_db, test_user, web_document):
    kb = test_db.get(Kind, web_document.kind_id)
    kb.json = {"spec": {"name": "Attachment-only knowledge base"}}
    test_db.commit()

    with pytest.raises(ValidationException, match="requires a retrieval configuration"):
        KnowledgeService.update_knowledge_base(
            test_db,
            kb.id,
            test_user.id,
            KnowledgeBaseUpdate(web_auto_update_enabled=True),
        )


@pytest.mark.asyncio
async def test_manual_refresh_cannot_overwrite_the_snapshot_of_an_automatic_refresh(
    test_db, test_user, web_document, monkeypatch
):
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    kb_id = web_document.kind_id
    user_id = test_user.id
    document_id = web_document.id
    bodies = {111: b"last indexed body", 222: b"automatic candidate"}
    monkeypatch.setattr(
        tasks.context_service,
        "upload_attachment",
        Mock(return_value=(SimpleNamespace(id=222), None)),
    )
    monkeypatch.setattr(tasks.context_service, "get_context", Mock())
    monkeypatch.setattr(
        knowledge_orchestrator,
        "_schedule_indexing_celery",
        Mock(return_value={"scheduled": True}),
    )

    def overwrite(*, context_id, binary_data, **kwargs):
        bodies[context_id] = binary_data
        return SimpleNamespace(id=context_id), None

    monkeypatch.setattr(
        tasks.context_service, "overwrite_attachment_internal", overwrite
    )

    async def scrape(url):
        from sqlalchemy.orm import Session

        with Session(
            test_db.get_bind(), join_transaction_mode="create_savepoint"
        ) as background:
            assert (
                tasks.stage_and_enqueue_web_refresh(
                    background,
                    background.get(KnowledgeDocument, document_id),
                    background.get(Kind, kb_id),
                    background.get(User, user_id),
                    bodies[222],
                )
                == "scheduled"
            )
        return SimpleNamespace(
            success=True,
            url=url,
            content="manual candidate",
            scraped_at=datetime.now(timezone.utc),
            title=None,
            description=None,
        )

    monkeypatch.setattr(
        "app.services.web_scraper.get_web_scraper_service",
        lambda: SimpleNamespace(scrape_url=scrape),
    )
    result = await knowledge_orchestrator.refresh_web_document(
        test_db, test_user, document_id
    )

    assert bodies[111] == b"last indexed body"
    assert not result["success"]
    assert mark_document_index_failed(test_db, document_id, 2)
    assert test_db.get(KnowledgeDocument, document_id).attachment_id == 111


@pytest.mark.asyncio
@pytest.mark.parametrize("repair_disabled_document", [False, True])
async def test_manual_refresh_with_automatic_refresh_turned_off(
    test_db, test_user, web_document, monkeypatch, repair_disabled_document
):
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", False)
    if repair_disabled_document:
        web_document.status = DocumentStatus.DISABLED
        web_document.is_active = False
        web_document.index_status = DocumentIndexStatus.FAILED
        web_document.source_config = {
            **web_document.source_config,
            tasks.WEB_INDEX_RECOVERY_ATTACHMENT_KEY: web_document.attachment_id,
        }
        test_db.commit()
        monkeypatch.setattr(
            tasks.context_service,
            "upload_attachment",
            Mock(return_value=(SimpleNamespace(id=222), None)),
        )
    monkeypatch.setattr(tasks.context_service, "get_context", Mock())
    overwrite = Mock(
        return_value=(SimpleNamespace(id=web_document.attachment_id), None)
    )
    monkeypatch.setattr(
        tasks.context_service, "overwrite_attachment_internal", overwrite
    )
    schedule = Mock(return_value={"scheduled": True})
    monkeypatch.setattr(knowledge_orchestrator, "_schedule_indexing_celery", schedule)
    scrape = AsyncMock(
        return_value=SimpleNamespace(
            success=True,
            url="https://example.com/page",
            content="manual refresh",
            scraped_at=datetime.now(timezone.utc),
            title=None,
            description=None,
        )
    )
    monkeypatch.setattr(
        "app.services.web_scraper.get_web_scraper_service",
        lambda: SimpleNamespace(scrape_url=scrape),
    )

    result = await knowledge_orchestrator.refresh_web_document(
        test_db, test_user, web_document.id
    )

    assert result["success"]
    if repair_disabled_document:
        overwrite.assert_not_called()
        assert mark_document_index_started(test_db, web_document.id, 2).should_execute
        assert mark_document_index_succeeded(test_db, web_document.id, 2)
        assert web_document.status == DocumentStatus.DISABLED
        assert web_document.attachment_id == 222
        assert tasks.WEB_INDEX_RECOVERY_ATTACHMENT_KEY not in web_document.source_config
    else:
        overwrite.assert_called_once()
        assert "prepared_index" not in schedule.call_args.kwargs
        assert "_pending_external_refresh" not in web_document.source_config


def test_fetch_releases_crawler_on_its_own_loop(monkeypatch):
    from app.services.web_scraper import scraper_service

    monkeypatch.setattr(scraper_service, "_service", None)
    monkeypatch.setattr(tasks.distributed_lock, "owned_lock", Mock())
    closed_loops = []

    async def scrape(self, url):
        if not hasattr(self, "owner_loop"):
            self.owner_loop = asyncio.get_running_loop()
        assert asyncio.get_running_loop() is self.owner_loop
        return SimpleNamespace(content=url)

    async def close(self):
        assert asyncio.get_running_loop() is self.owner_loop
        closed_loops.append(self.owner_loop)

    monkeypatch.setattr(scraper_service.WebScraperService, "scrape_url", scrape)
    monkeypatch.setattr(scraper_service.WebScraperService, "close", close)
    for url in ("https://example.com/a", "https://example.com/b"):
        assert asyncio.run(tasks._fetch(url)).content == url
    assert len(closed_loops) == 2
