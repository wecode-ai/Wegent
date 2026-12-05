# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for knowledge Celery tasks."""

from contextlib import ExitStack, contextmanager, nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from celery.exceptions import SoftTimeLimitExceeded
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.services.knowledge.index_state_machine import mark_document_index_succeeded
from app.services.rag.remote_gateway import RemoteRagGateway, RemoteRagGatewayError
from app.tasks.knowledge_tasks import (
    LateIndexCleanupError,
    _build_stale_processing_error,
    _delete_late_index_if_document_was_deleted,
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


def test_index_document_task_can_succeed_after_duplicate_exhausts_lock_retries(
    test_db: Session,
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

    def finish_indexing(**_: object) -> dict[str, str | int]:
        with _task_request_context(retries=index_document_task.max_retries):
            duplicate = index_document_task.run(**task_kwargs)

        test_db.refresh(document)
        observations.append(
            (duplicate["status"], duplicate["reason"], document.index_status)
        )
        assert mark_document_index_succeeded(
            test_db, document.id, document.index_generation
        )
        return {"status": "success", "indexed_count": 1}

    with (
        _task_request_context(retries=0),
        patch(
            "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
            side_effect=[_lock_context(True), _lock_context(False)],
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
        ("skipped", "lock_retry_exhausted", DocumentIndexStatus.INDEXING)
    ]
    assert result["status"] == "success"
    assert document.index_status == DocumentIndexStatus.SUCCESS


def test_index_document_task_cleans_up_after_lock_retry_exhaustion(
    monkeypatch: pytest.MonkeyPatch,
):
    """An exhausted lock retry still removes a late reference for a deleted document."""
    retry_mock = MagicMock()
    cleanup_mock = MagicMock(return_value=True)
    monkeypatch.setattr(index_document_task, "retry", retry_mock)

    with _task_request_context(retries=index_document_task.max_retries):
        with (
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(False),
            ),
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            ),
            patch(
                "app.services.knowledge.index_state_machine.mark_document_index_failed",
            ),
            patch(
                "app.tasks.knowledge_tasks._delete_late_index_if_document_was_deleted",
                cleanup_mock,
            ),
        ):
            result = index_document_task.run(**_task_kwargs())

    retry_mock.assert_not_called()
    cleanup_mock.assert_called_once()
    assert result["status"] == "skipped"
    assert result["reason"] == "lock_retry_exhausted"
    assert result["deleted_late_index"] is True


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
    "interruption",
    [
        "transport",
        "soft_limit_during_wait",
        "soft_limit_during_request_build",
        "soft_limit_during_preparation",
    ],
)
def test_index_document_task_only_waits_for_a_possible_callback(
    test_db: Session,
    interruption: str,
) -> None:
    task_kwargs = _task_kwargs()
    document = KnowledgeDocument(
        kind_id=int(task_kwargs["knowledge_base_id"]),
        user_id=task_kwargs["user_id"],
        name="long.md",
        file_extension="md",
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=task_kwargs["index_generation"],
    )
    test_db.add(document)
    test_db.commit()
    task_kwargs["document_id"] = document.id

    before_submission = interruption in {
        "soft_limit_during_preparation",
        "soft_limit_during_request_build",
    }
    gateway = RemoteRagGateway()
    post_error = (
        RemoteRagGatewayError("connection lost", code="remote_transport_error")
        if interruption == "transport"
        else SoftTimeLimitExceeded()
    )
    preparation = SimpleNamespace(
        gateway=gateway,
        runtime_spec=SimpleNamespace(
            attempt=object(),
            source=SimpleNamespace(source_type="attachment", attachment_id=2),
            knowledge_base_id=1,
            document_id=document.id,
        ),
        delete_spec=None,
        kb_info=SimpleNamespace(index_owner_user_id=3),
        skip_result=None,
    )
    with (
        _task_request_context(retries=0),
        patch(
            "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
            side_effect=lambda *args, **kwargs: _lock_context(True),
        ),
        patch(
            "app.tasks.knowledge_tasks.SessionLocal", return_value=nullcontext(test_db)
        ),
        patch("app.services.knowledge.indexing.SessionLocal"),
        patch(
            "app.services.knowledge.indexing._prepare_indexing_runtime",
            return_value=preparation,
            side_effect=(
                SoftTimeLimitExceeded()
                if interruption == "soft_limit_during_preparation"
                else None
            ),
        ),
        patch(
            "app.services.rag.remote_gateway._build_remote_index_request",
            side_effect=(
                SoftTimeLimitExceeded()
                if interruption == "soft_limit_during_request_build"
                else None
            ),
        ),
        patch.object(gateway, "_post_model", side_effect=post_error) as post,
    ):
        if before_submission:
            with pytest.raises(SoftTimeLimitExceeded):
                index_document_task.run(**task_kwargs)
        else:
            result = index_document_task.run(**task_kwargs)
            redelivery = index_document_task.run(**task_kwargs)
            assert result["status"] == "pending"
            assert result["reason"] == "runtime_wait_interrupted"
            assert redelivery["status"] == "skipped"
            assert redelivery["reason"] == "already_in_progress"

    test_db.refresh(document)
    assert document.index_generation == task_kwargs["index_generation"]
    if before_submission:
        assert document.index_status == DocumentIndexStatus.FAILED
        post.assert_not_awaited()
    else:
        assert document.index_status == DocumentIndexStatus.INDEXING
        post.assert_awaited_once()


def test_index_document_task_compensates_a_late_index_after_a_failed_write():
    """An indexing failure that arrives after the document is gone cleans up."""
    start_decision = MagicMock(should_execute=True, reason="started")
    cleanup_mock = MagicMock(return_value=True)

    with _task_request_context(retries=0), ExitStack() as stack:
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(True),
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
                "app.services.knowledge.index_state_machine.mark_document_index_failed",
                return_value=False,
            )
        )
        stack.enter_context(
            patch(
                "app.services.knowledge.indexing.run_document_indexing",
                side_effect=RuntimeError("runtime unavailable"),
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks._delete_late_index_if_document_was_deleted",
                cleanup_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            )
        )
        result = index_document_task.run(**_task_kwargs())

    cleanup_mock.assert_called_once()
    assert result["reason"] == "stale_failure"


def test_index_document_task_retries_a_failed_late_index_cleanup():
    """A failed compensation retries instead of ending as a clean skip."""
    from celery.exceptions import Retry

    start_decision = MagicMock(should_execute=False, reason="document_not_found")
    cleanup_mock = MagicMock(side_effect=RuntimeError("vector store down"))
    retry_mock = MagicMock(side_effect=Retry("retry requested"))

    with _task_request_context(retries=0), ExitStack() as stack:
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(True),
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
                "app.tasks.knowledge_tasks._delete_late_index_if_document_was_deleted",
                cleanup_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            )
        )
        stack.enter_context(patch.object(index_document_task, "retry", retry_mock))
        with pytest.raises(Retry):
            index_document_task.run(**_task_kwargs())

    cleanup_mock.assert_called_once()
    retry_mock.assert_called_once()
    assert retry_mock.call_args.kwargs["countdown"] > 0


def test_index_document_task_owns_a_failed_cleanup_outside_a_worker():
    """A direct call cannot retry, so the cleanup failure is its own failure."""
    start_decision = MagicMock(should_execute=False, reason="document_not_found")
    cleanup_mock = MagicMock(side_effect=RuntimeError("vector store down"))

    with _task_request_context(retries=0), ExitStack() as stack:
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(True),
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
                "app.tasks.knowledge_tasks._delete_late_index_if_document_was_deleted",
                cleanup_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            )
        )
        with pytest.raises(LateIndexCleanupError, match="vector store down"):
            index_document_task.run(**_task_kwargs())

    cleanup_mock.assert_called_once()


def test_index_document_task_reports_an_exhausted_late_index_cleanup():
    """The last allowed attempt re-raises, so the cleanup failure stays visible."""
    start_decision = MagicMock(should_execute=False, reason="document_not_found")
    cleanup_mock = MagicMock(side_effect=RuntimeError("vector store down"))
    retry_mock = MagicMock()

    with (
        _task_request_context(retries=settings.KNOWLEDGE_INDEX_LOCK_MAX_RETRIES),
        ExitStack() as stack,
    ):
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(True),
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
                "app.tasks.knowledge_tasks._delete_late_index_if_document_was_deleted",
                cleanup_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            )
        )
        stack.enter_context(patch.object(index_document_task, "retry", retry_mock))
        with pytest.raises(LateIndexCleanupError, match="vector store down"):
            index_document_task.run(**_task_kwargs())

    cleanup_mock.assert_called_once()
    retry_mock.assert_not_called()


def test_index_document_task_retry_only_cleans_a_deleted_document():
    """A retried task for a deleted document cleans up instead of indexing again."""
    start_decision = MagicMock(should_execute=False, reason="document_not_found")
    cleanup_mock = MagicMock(return_value=True)
    indexing_mock = MagicMock()

    with _task_request_context(retries=1), ExitStack() as stack:
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
                return_value=_lock_context(True),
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
                "app.services.knowledge.indexing.run_document_indexing",
                indexing_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks._delete_late_index_if_document_was_deleted",
                cleanup_mock,
            )
        )
        stack.enter_context(
            patch(
                "app.tasks.knowledge_tasks.SessionLocal",
                side_effect=_session_factory(),
            )
        )
        result = index_document_task.run(**_task_kwargs())

    indexing_mock.assert_not_called()
    cleanup_mock.assert_called_once()
    assert result["status"] == "skipped"
    assert result["reason"] == "document_not_found"
    assert result["deleted_late_index"] is True


def test_delete_late_index_uses_deleted_document_ref():
    db = MagicMock()
    db.query.return_value.filter.return_value.first.return_value = None
    gateway = MagicMock()
    gateway.delete_document_index = AsyncMock(return_value={"status": "deleted"})
    delete_spec = object()

    with (
        patch(
            "app.services.knowledge.indexing.get_kb_index_info",
            return_value=SimpleNamespace(index_owner_user_id=9),
        ),
        patch(
            "app.services.rag.runtime_resolver.RagRuntimeResolver.build_delete_runtime_spec",
            return_value=delete_spec,
        ) as build_spec,
        patch(
            "app.services.rag.gateway_factory.get_rag_gateway",
            return_value=gateway,
        ),
    ):
        deleted = _delete_late_index_if_document_was_deleted(
            db=db,
            document_id=4,
            knowledge_base_id="1",
            user_id=3,
        )

    assert deleted is True
    build_spec.assert_called_once_with(
        db=db,
        knowledge_base_id=1,
        document_ref="4",
        index_owner_user_id=9,
    )
    gateway.delete_document_index.assert_awaited_once_with(delete_spec, db=db)
