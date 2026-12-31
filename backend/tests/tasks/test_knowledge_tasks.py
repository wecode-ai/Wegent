# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for knowledge Celery tasks."""

from contextlib import ExitStack, contextmanager, nullcontext
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from celery.exceptions import Retry
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.schemas.background_task import BackgroundTaskResult
from app.tasks.knowledge_tasks import (
    _build_stale_processing_error,
    generate_document_summary_task,
    index_document_task,
)


@pytest.mark.parametrize(
    "result",
    [
        BackgroundTaskResult(False, 0, 0, "", error="Summary execution failed"),
        BackgroundTaskResult(True, 1, 2, "invalid JSON"),
    ],
)
def test_document_summary_failure_is_terminal(result: BackgroundTaskResult) -> None:
    with (
        patch.object(settings, "SUMMARY_ENABLED", True),
        patch("app.tasks.knowledge_tasks.SessionLocal"),
        patch("app.services.knowledge.get_summary_service") as service,
        patch.object(generate_document_summary_task, "retry") as retry,
    ):
        service.return_value.trigger_document_summary = AsyncMock(return_value=result)
        with pytest.raises(RuntimeError, match="Summary generation failed"):
            generate_document_summary_task.run(4, 3, "tester")
        retry.assert_not_called()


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


def test_index_document_task_keeps_accepted_generation_active_after_duplicate(
    test_db: Session,
    lease_store,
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
    test_db.add(document)
    test_db.commit()
    task_kwargs["document_id"] = document.id
    observations = []

    def create_lease(*args, **kwargs):
        test_db.refresh(document)
        assert document.index_status == DocumentIndexStatus.QUEUED
        return True

    lease_store.set.side_effect = create_lease

    def finish_indexing(**_: object) -> dict[str, str | int]:
        with _task_request_context(retries=index_document_task.max_retries):
            duplicate = index_document_task.run(**task_kwargs)

        test_db.refresh(document)
        observations.append(
            (duplicate["status"], duplicate["reason"], document.index_status)
        )
        assert lease_store.set.call_count == 1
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
