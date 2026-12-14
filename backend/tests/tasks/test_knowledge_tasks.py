# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for knowledge Celery tasks."""

import asyncio
from contextlib import ExitStack, contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from heapq import heappop, heappush
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from celery.exceptions import Retry
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.tasks.knowledge_tasks import (
    _build_stale_processing_error,
    index_document_task,
)


@contextmanager
def _lock_context(acquired: bool):
    yield acquired


@contextmanager
def _task_request_context(*, retries: int):
    index_document_task.push_request(
        id="task-1",
        retries=retries,
        hostname="worker-1",
    )
    try:
        yield
    finally:
        index_document_task.pop_request()


def _task_kwargs() -> dict:
    return {
        "knowledge_base_id": "1",
        "attachment_id": 2,
        "retriever_name": "retriever-1",
        "retriever_namespace": "default",
        "embedding_model_name": "embedding-1",
        "embedding_model_namespace": "default",
        "user_id": 3,
        "user_name": "tester",
        "document_id": 4,
        "index_generation": 5,
        "splitter_config_dict": None,
        "trigger_summary": False,
    }


def _session_factory():
    """Return a SessionLocal side effect that yields a fresh mock session."""

    def _open_session():
        return nullcontext(MagicMock())

    return _open_session


@pytest.fixture(autouse=True)
def lease_store(monkeypatch):
    client = MagicMock()
    monkeypatch.setattr("app.services.knowledge.index_lease._client", lambda: client)
    return client


@pytest.mark.parametrize("exhausted", [False, True])
@pytest.mark.parametrize("prior_domain_retries", [0, 2])
def test_web_busy_retry_is_bounded_without_changing_publication(
    test_db, test_user, monkeypatch, exhausted, prior_domain_retries
):
    from celery.exceptions import Retry

    from app.models.knowledge import KnowledgeDocument
    from app.services.knowledge.web_refresh import WebRefreshBusy
    from app.tasks.web_auto_update_tasks import refresh_web_document_task

    monkeypatch.setattr(settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    document = KnowledgeDocument(
        kind_id=1,
        user_id=test_user.id,
        name="web.md",
        file_extension="md",
        file_size=8,
        source_type="web",
        is_active=True,
        status="enabled",
        index_status="success",
        index_generation=3,
        source_config={"published_generation": 2},
    )
    test_db.add(document)
    test_db.commit()
    monkeypatch.setattr(
        "app.tasks.web_auto_update_tasks.SessionLocal", lambda: nullcontext(test_db)
    )
    busy = WebRefreshBusy("Domain is busy")
    monkeypatch.setattr(
        "app.tasks.web_auto_update_tasks.refresh_web_document",
        AsyncMock(side_effect=busy),
    )
    retry = MagicMock(side_effect=Retry())
    monkeypatch.setattr(refresh_web_document_task, "retry", retry)
    refresh_web_document_task.push_request(retries=prior_domain_retries)
    try:
        if exhausted:
            result = refresh_web_document_task.run(
                document.id,
                3,
                document_lock_retries=refresh_web_document_task.max_retries,
            )
            assert result == {"status": "skipped", "reason": "busy_retry_exhausted"}
            retry.assert_not_called()
        else:
            with pytest.raises(Retry):
                refresh_web_document_task.run(document.id, 3)
            assert retry.call_args.kwargs["kwargs"] == {
                "document_id": document.id,
                "expected_generation": 3,
                "document_lock_retries": 1,
            }
            assert (
                retry.call_args.kwargs["countdown"]
                == settings.KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS
            )
    finally:
        refresh_web_document_task.pop_request()
    test_db.refresh(document)
    assert document.source_config["published_generation"] == 2
    assert document.index_status == DocumentIndexStatus.SUCCESS
    assert document.is_active and document.status == "enabled"


@pytest.mark.parametrize("expires_soon", [False, True])
def test_web_domain_wait_preserves_deadline_and_allows_batch_progress(
    test_db, test_user, monkeypatch, expires_soon
):
    from celery.exceptions import Retry

    from app.models.kind import Kind
    from app.models.knowledge import KnowledgeDocument
    from app.models.subtask_context import SubtaskContext
    from app.services.knowledge import web_refresh
    from app.services.knowledge.web_publication import config_fingerprint, content_hash
    from app.services.web_scraper import ScrapedContent
    from app.tasks import web_auto_update_tasks as tasks
    from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind

    start = datetime(2026, 11, 19, tzinfo=timezone.utc)
    clock = {"seconds": 0.0, "busy_until": 30.0}
    deadline = start + timedelta(seconds=10 if expires_soon else 600)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return start + timedelta(seconds=clock["seconds"])

    lease = SimpleNamespace(owned=lambda: True)
    monkeypatch.setattr(
        web_refresh.distributed_lock,
        "owned_watchdog_context",
        lambda name, **kw: nullcontext(
            None
            if name.startswith("web-fetch:") and clock["seconds"] < clock["busy_until"]
            else lease
        ),
    )
    redis = MagicMock()
    redis.time.side_effect = lambda: (clock["seconds"], 0)
    redis.get.return_value = None
    monkeypatch.setattr(web_refresh.distributed_lock, "_redis_client", redis)

    async def scrape(url, **kwargs):
        # Another worker can occupy the domain for longer than the first retry.
        clock["busy_until"] = clock["seconds"] + 30
        return ScrapedContent(url=url, content="Open 9am-6pm.")

    monkeypatch.setattr(
        "app.services.web_scraper.WebScraperService",
        lambda: SimpleNamespace(scrape_url=scrape, close=AsyncMock()),
    )

    monkeypatch.setattr(tasks, "datetime", Clock)
    monkeypatch.setattr(tasks, "uniform", lambda a, b: 0)
    monkeypatch.setattr(tasks.refresh_web_document_task, "default_retry_delay", 15)
    monkeypatch.setattr(tasks.refresh_web_document_task, "max_retries", 1)
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(test_db))
    # Retain Celery's real retry/signature construction; replace only transport.
    monkeypatch.setattr(tasks.refresh_web_document_task, "apply_async", MagicMock())
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="domain-batch",
        namespace="default",
        is_active=True,
        json={
            "spec": {
                "webAutoUpdateEnabled": True,
                "retrievalConfig": {
                    "retriever_name": "store",
                    "embedding_config": {"model_name": "embed"},
                },
            }
        },
    )
    test_db.add_all(
        [
            kb,
            retriever_kind(test_user.id, "store"),
            embedding_model_kind(test_user.id, "embed"),
        ]
    )
    test_db.commit()
    attachments = [
        SubtaskContext(
            user_id=test_user.id,
            context_type="attachment",
            name=f"web-{i}.md",
            status="ready",
            binary_data=b"Open 9am-6pm.",
        )
        for i in range(3)
    ]
    test_db.add_all(attachments)
    test_db.flush()
    documents = [
        KnowledgeDocument(
            kind_id=kb.id,
            user_id=test_user.id,
            attachment_id=attachment.id,
            name=attachment.name,
            file_extension="md",
            file_size=8,
            source_type="web",
            is_active=True,
            status="enabled",
            index_status=DocumentIndexStatus.SUCCESS,
            index_generation=3,
            source_config={
                "url": "https://example.com/hours",
                "published_generation": 2,
                "webAutoUpdate": {"content_hash": content_hash("Open 9am-6pm.")},
            },
        )
        for attachment in attachments
    ]
    test_db.add_all(documents)
    test_db.commit()
    for document in documents:
        document.source_config = {
            **document.source_config,
            "published_index_fingerprint": config_fingerprint(kb, document, test_db),
        }
    test_db.commit()
    pending = [(0, document.id, 0, 3) for document in documents]
    completed, expired = [], []
    while pending:
        when, document_id, retries, expected_generation = heappop(pending)
        clock["seconds"] = when
        task = tasks.refresh_web_document_task
        task.push_request(
            id=f"web-{document_id}",
            retries=retries,
            called_directly=False,
            expires=deadline.isoformat(),
            args=(),
            kwargs={},
        )
        try:
            try:
                result = task.run(document_id, expected_generation)
            except Retry as retry:
                assert retry.sig.options["expires"] == deadline
                assert retry.sig.kwargs["document_id"] == document_id
                generation = retry.sig.kwargs["expected_generation"]
                assert generation == expected_generation + 1
                heappush(
                    pending,
                    (
                        when + retry.when,
                        retry.sig.kwargs["document_id"],
                        retry.sig.options["retries"],
                        generation,
                    ),
                )
            else:
                if expires_soon:
                    assert result["reason"] == "domain_wait_expired"
                    expired.append(document_id)
                else:
                    assert result["status"] == "accepted"
                    assert retries > settings.KNOWLEDGE_INDEX_LOCK_MAX_RETRIES
                    completed.append(document_id)
        finally:
            task.pop_request()
    assert (expired if expires_soon else completed) == [d.id for d in documents]
    for document in documents:
        test_db.refresh(document)
        assert document.source_config["published_generation"] == 2
        assert document.index_status == DocumentIndexStatus.SUCCESS
        assert document.is_active and document.status == "enabled"


def test_capped_domain_delay_preserves_retry_budget(monkeypatch):
    from celery.exceptions import Retry

    from app.services.knowledge.web_refresh import WebRefreshDomainBusy
    from app.tasks import web_auto_update_tasks as tasks

    task = tasks.refresh_web_document_task
    db = MagicMock()
    db.query.return_value.filter.return_value.first.side_effect = [
        SimpleNamespace(index_generation=3, user_id=2),
        SimpleNamespace(id=2),
    ]
    monkeypatch.setattr(tasks.settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    monkeypatch.setattr(tasks, "SessionLocal", lambda: nullcontext(db))
    monkeypatch.setattr(
        tasks,
        "refresh_web_document",
        AsyncMock(side_effect=WebRefreshDomainBusy("Domain is busy")),
    )
    monkeypatch.setattr(tasks, "uniform", lambda a, b: 0)
    monkeypatch.setattr(task, "default_retry_delay", 600)
    monkeypatch.setattr(task, "apply_async", MagicMock())
    deadline = datetime.now(timezone.utc) + timedelta(hours=12)
    task.push_request(
        id="web-1",
        retries=144,
        expires=deadline,
        called_directly=False,
        args=(),
        kwargs={},
    )
    try:
        with pytest.raises(Retry) as retried:
            task.run(1, 3)
    finally:
        task.pop_request()

    assert retried.value.when == 300
    assert retried.value.sig.options["retries"] == 145
    assert retried.value.sig.options["expires"] == deadline
    assert retried.value.sig.kwargs["document_lock_retries"] == 0


@pytest.mark.parametrize("failure", ["fetch", "startup_timeout"])
def test_web_refresh_closes_browser_on_each_task_event_loop(monkeypatch, failure):
    import crawl4ai

    from app.services.knowledge.web_refresh import (
        distributed_lock,
        scrape_with_domain_lease,
    )
    from app.services.web_scraper import ScrapedContent, WebScraperService

    crawlers = []

    class LoopBoundCrawler:
        def __init__(self, **kwargs):
            self.crawler_strategy = MagicMock()
            self.closed = False
            crawlers.append(self)

        async def start(self):
            self.loop = asyncio.get_running_loop()
            if failure == "startup_timeout" and len(crawlers) == 1:
                await asyncio.Future()

        async def close(self):
            assert self.loop is asyncio.get_running_loop()
            self.closed = True

    async def scrape(service, url, *, allow_short_content):
        crawler = await service._get_crawler()
        assert crawler.loop is asyncio.get_running_loop()
        if url.endswith("/failure"):
            raise RuntimeError("fetch stopped")
        return ScrapedContent(url=url, content="Opening hours")

    monkeypatch.setattr(crawl4ai, "AsyncWebCrawler", LoopBoundCrawler)
    monkeypatch.setattr(WebScraperService, "_scrape_url_impl", scrape)
    monkeypatch.setattr(WebScraperService, "_resolve_total_timeout", lambda *_: 0.05)
    lease = SimpleNamespace(owned=lambda: True)
    monkeypatch.setattr(
        distributed_lock, "owned_watchdog_context", lambda name: nullcontext(lease)
    )
    redis = MagicMock()
    redis.time.return_value = (100, 0)
    redis.get.return_value = None
    monkeypatch.setattr(distributed_lock, "_redis_client", redis)

    result = asyncio.run(scrape_with_domain_lease("https://example.org/failure"))
    assert not result.success
    if failure == "startup_timeout":
        assert result.error_code == "FETCH_TIMEOUT"
    assert crawlers[0].closed
    assert asyncio.run(scrape_with_domain_lease("https://example.org/hours")).success
    assert len(crawlers) == 2
    assert crawlers[1].closed
    assert crawlers[0].loop is not crawlers[1].loop


@pytest.mark.parametrize(
    ("status", "expected_stage", "expected_code"),
    [
        (
            DocumentIndexStatus.PENDING_CONVERSION,
            "conversion",
            "conversion_timeout",
        ),
        (DocumentIndexStatus.CONVERTING, "conversion", "conversion_timeout"),
        (DocumentIndexStatus.QUEUED, "indexing", "indexing_timeout"),
        (DocumentIndexStatus.INDEXING, "indexing", "indexing_timeout"),
    ],
)
def test_stale_processing_error_uses_public_timeout_code(
    status, expected_stage: str, expected_code: str
) -> None:
    error = _build_stale_processing_error(status, generation=3)

    assert error.stage.value == expected_stage
    assert error.code == expected_code
    assert error.generation == 3


def test_index_document_task_retries_when_lock_is_held(
    monkeypatch: pytest.MonkeyPatch,
):
    retry_mock = MagicMock(side_effect=RuntimeError("retry-called"))
    monkeypatch.setattr(index_document_task, "retry", retry_mock)

    with _task_request_context(retries=0):
        with patch(
            "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
            return_value=_lock_context(False),
        ):
            with pytest.raises(RuntimeError, match="retry-called"):
                index_document_task.run(**_task_kwargs())

    retry_mock.assert_called_once()
    assert (
        retry_mock.call_args.kwargs["countdown"]
        == settings.KNOWLEDGE_INDEX_LOCK_RETRY_DELAY_SECONDS
    )


@pytest.mark.parametrize("versioned", [False, True])
def test_index_document_task_keeps_accepted_generation_active_after_duplicate(
    test_db: Session,
    lease_store,
    versioned,
) -> None:
    task_kwargs = _task_kwargs()
    document = KnowledgeDocument(
        kind_id=int(task_kwargs["knowledge_base_id"]),
        user_id=task_kwargs["user_id"],
        attachment_id=task_kwargs["attachment_id"],
        name="test.html",
        file_extension="html",
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=task_kwargs["index_generation"],
    )
    if versioned:
        task_kwargs["publication_generation"] = task_kwargs["index_generation"]
        task_kwargs["attachment_id"] += 1
        document.source_type = "web"
        document.source_config = {
            "_web_refresh": {
                "generation": task_kwargs["publication_generation"],
                "attachment_id": task_kwargs["attachment_id"],
            },
        }
    test_db.add(document)
    test_db.commit()
    task_kwargs["document_id"] = document.id
    observations = []

    def create_lease(*args, **kwargs):
        test_db.refresh(document)
        assert document.index_status == DocumentIndexStatus.QUEUED
        return True

    lease_store.set.side_effect = create_lease

    def finish_indexing(**kwargs: object) -> dict[str, str | int]:
        with _task_request_context(retries=index_document_task.max_retries):
            duplicate = index_document_task.run(**task_kwargs)

        test_db.refresh(document)
        observations.append(
            (duplicate["status"], duplicate["reason"], document.index_status)
        )
        assert lease_store.set.call_count == 1
        if versioned:
            assert kwargs["attachment_id"] != document.attachment_id
            assert kwargs["publication_generation"] == document.index_generation
            assert kwargs["submission_id"] == lease_store.set.call_args.args[1]
        else:
            assert "submission_id" not in kwargs
        return {"status": "accepted"}

    with (
        _task_request_context(retries=0),
        patch(
            "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
            side_effect=[_lock_context(True), _lock_context(True)],
        ),
        patch(
            "app.tasks.knowledge_tasks.SessionLocal", return_value=nullcontext(test_db)
        ),
        patch(
            "app.services.knowledge.indexing.run_document_indexing",
            side_effect=finish_indexing,
        ),
    ):
        result = index_document_task.run(**task_kwargs)

    test_db.refresh(document)
    assert observations == [
        ("skipped", "already_in_progress", DocumentIndexStatus.INDEXING)
    ]
    assert result["status"] == "accepted"
    assert document.index_status == DocumentIndexStatus.INDEXING


def test_index_document_task_marks_skip_result_as_failed():
    start_decision = MagicMock(should_execute=True, reason="started")
    success_finalize_mock = MagicMock()
    failed_finalize_mock = MagicMock(return_value=True)

    with _task_request_context(retries=0), ExitStack() as stack:
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(True),
            )
        )
        stack.enter_context(
            patch(
                "app.services.knowledge.index_state_machine.check_document_index_start",
                return_value=start_decision,
            )
        )
        stack.enter_context(
            patch(
                "app.services.knowledge.index_state_machine.mark_document_index_started",
                return_value=start_decision,
            )
        )
        stack.enter_context(
            patch(
                "app.services.knowledge.index_state_machine.mark_document_index_succeeded",
                success_finalize_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.services.knowledge.index_state_machine.mark_document_index_failed",
                failed_finalize_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.services.knowledge.indexing.run_document_indexing",
                return_value={
                    "status": "skipped",
                    "reason": "unsupported_document",
                    "document_id": 4,
                    "knowledge_base_id": "1",
                },
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            )
        )
        result = index_document_task.run(**_task_kwargs())

    failed_finalize_mock.assert_called_once()
    success_finalize_mock.assert_not_called()
    assert result["status"] == "skipped"
    assert result["reason"] == "unsupported_document"
    assert result["index_generation"] == 5


@pytest.mark.parametrize(
    ("ambiguous", "status"),
    [(True, DocumentIndexStatus.INDEXING), (False, DocumentIndexStatus.FAILED)],
)
def test_index_submission_failure_distinguishes_lost_response(
    test_db: Session,
    ambiguous: bool,
    status: DocumentIndexStatus,
    lease_store,
) -> None:
    from app.services.rag.remote_gateway import (
        IndexSubmissionUnknown,
        RemoteRagGatewayError,
    )

    kwargs = _task_kwargs()
    document = KnowledgeDocument(
        kind_id=1,
        user_id=3,
        attachment_id=2,
        name="test.md",
        file_extension="md",
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=5,
    )
    test_db.add(document)
    test_db.commit()
    kwargs["document_id"] = document.id
    error = (
        IndexSubmissionUnknown("read timeout")
        if ambiguous
        else RemoteRagGatewayError("overloaded")
    )

    with (
        patch(
            "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
            return_value=_lock_context(True),
        ),
        patch(
            "app.tasks.knowledge_tasks.SessionLocal", return_value=nullcontext(test_db)
        ),
        patch(
            "app.services.knowledge.indexing.run_document_indexing", side_effect=error
        ),
    ):
        if ambiguous:
            assert index_document_task.run(**kwargs)["status"] == "submission_unknown"
        else:
            with pytest.raises(RemoteRagGatewayError):
                index_document_task.run(**kwargs)

    test_db.refresh(document)
    assert document.index_status == status
    assert lease_store.eval.call_count == (0 if ambiguous else 1)


@pytest.mark.parametrize(
    ("code", "http_status"), [("index_overloaded", 429), ("index_draining", 503)]
)
def test_runtime_backpressure_defers_same_generation_without_failing(
    test_db: Session,
    lease_store,
    code: str,
    http_status: int,
) -> None:
    from app.services.rag.remote_gateway import RemoteRagGatewayError

    document = KnowledgeDocument(
        kind_id=1,
        user_id=3,
        attachment_id=2,
        name="test.pdf",
        file_extension="pdf",
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=5,
    )
    test_db.add(document)
    test_db.commit()
    kwargs = _task_kwargs() | {"document_id": document.id}
    rejection = RemoteRagGatewayError(code, code=code, status_code=http_status)
    from redis.exceptions import RedisError

    lease_store.eval.side_effect = RedisError("lease cleanup unavailable")
    with (
        _task_request_context(retries=0),
        patch(
            "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
            side_effect=lambda *a, **kw: _lock_context(True),
        ),
        patch(
            "app.tasks.knowledge_tasks.SessionLocal", return_value=nullcontext(test_db)
        ),
        patch(
            "app.services.knowledge.indexing.run_document_indexing",
            side_effect=[rejection, {"status": "accepted"}],
        ),
        patch.object(index_document_task, "retry", return_value=Retry()) as retry,
    ):
        with pytest.raises(Retry):
            index_document_task.run(**kwargs)
        test_db.refresh(document)
        assert document.index_status == DocumentIndexStatus.QUEUED
        assert document.index_generation == 5
        assert document.processing_error_payload is None
        assert lease_store.eval.call_count == 1
        assert retry.call_args.kwargs["countdown"] > 3
        with _task_request_context(retries=1):
            index_document_task.request.headers = retry.call_args.kwargs["headers"]
            assert index_document_task.run(**kwargs)["status"] == "accepted"
        test_db.refresh(document)
        assert document.index_status == DocumentIndexStatus.INDEXING
        assert document.index_generation == 5
        keys = [call.args[0] for call in lease_store.set.call_args_list]
        assert len(keys) == len(set(keys)) == 2
