# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for knowledge indexing state machine helpers."""

import asyncio
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest
from sqlalchemy import create_engine, event, update
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.knowledge import (
    DocumentIndexStatus,
    KnowledgeDocument,
    KnowledgeDocumentExternalSource,
)
from app.models.user import User
from app.schemas.knowledge import DocumentProcessingStage
from app.services.knowledge.index_state_machine import (
    begin_external_import_attempt,
    mark_document_index_failed,
    mark_document_index_started,
    mark_document_index_succeeded,
    prepare_document_index_enqueue,
    prepare_external_refresh_enqueue,
)
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.processing_errors import (
    build_processing_error,
    map_indexing_exception,
)
from app.services.rag.remote_gateway import RemoteRagGatewayError


def _create_knowledge_base(test_db: Session, test_user: User) -> Kind:
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name=f"kb-{test_user.id}",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "KnowledgeBase",
            "metadata": {"name": f"kb-{test_user.id}", "namespace": "default"},
            "spec": {"name": "Test KB"},
            "status": {"state": "Available"},
        },
        created_at=datetime.now(),
        updated_at=datetime.now(),
    )
    test_db.add(kb)
    test_db.commit()
    test_db.refresh(kb)
    return kb


def _create_document(
    test_db: Session,
    test_user: User,
    knowledge_base: Kind,
    *,
    is_active: bool = False,
    index_status: DocumentIndexStatus = DocumentIndexStatus.NOT_INDEXED,
    index_generation: int = 0,
) -> KnowledgeDocument:
    document = KnowledgeDocument(
        kind_id=knowledge_base.id,
        attachment_id=0,
        name="test.pdf",
        file_extension="pdf",
        file_size=1024,
        user_id=test_user.id,
        is_active=is_active,
        status="enabled" if is_active else "disabled",
        source_type="file",
        index_status=index_status,
        index_generation=index_generation,
    )
    test_db.add(document)
    test_db.commit()
    test_db.refresh(document)
    return document


@pytest.mark.parametrize("completion", ["unchanged", "lease_lost", "replaced"])
def test_unchanged_refresh_cannot_overwrite_a_replacement(
    tmp_path, monkeypatch, completion
):
    from app.db.base import Base
    from app.models.subtask_context import SubtaskContext
    from app.services.knowledge import web_refresh
    from app.services.knowledge.web_publication import config_fingerprint, content_hash
    from app.services.web_scraper import ScrapedContent
    from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind

    # Independent connections ensure a replacement commit survives old rollback.
    engine = create_engine(f"sqlite:///{tmp_path}/refresh.sqlite")
    Base.metadata.create_all(engine)
    try:
        with Session(engine, expire_on_commit=False) as db:
            user = User(user_name="refresh-owner", password_hash="test", is_active=True)
            db.add(user)
            db.commit()
            kb = _create_knowledge_base(db, user)
            kb.json = {
                "spec": {
                    "retrievalConfig": {
                        "retriever_name": "store",
                        "embedding_config": {"model_name": "embed"},
                    }
                }
            }
            db.add_all(
                [
                    retriever_kind(user.id, "store"),
                    embedding_model_kind(user.id, "embed"),
                ]
            )
            document = _create_document(
                db,
                user,
                kb,
                is_active=True,
                index_status=DocumentIndexStatus.SUCCESS,
                index_generation=2,
            )
            body = "This is the unchanged published body with sufficient content."
            db.add(
                SubtaskContext(
                    id=11,
                    user_id=user.id,
                    context_type="attachment",
                    name="published.md",
                    status="ready",
                    binary_data=body.encode(),
                )
            )
            document.source_type = "web"
            document.attachment_id = 11
            document.source_config = {
                "url": "https://example.com",
                "published_generation": 2,
                "webAutoUpdate": {"content_hash": content_hash(body)},
            }
            db.commit()
            document.source_config = {
                **document.source_config,
                "published_index_fingerprint": config_fingerprint(kb, document, db),
            }
            db.commit()
            doc_id = document.id
            lease = MagicMock()
            lease.owned.return_value = True
            monkeypatch.setattr(
                web_refresh.distributed_lock,
                "owned_watchdog_context",
                lambda *a, **kw: nullcontext(lease),
            )
            armed = False

            async def fetch(url):
                nonlocal armed
                armed = completion != "unchanged"
                return ScrapedContent(url=url, content=body)

            monkeypatch.setattr(web_refresh, "scrape_with_domain_lease", fetch)
            dispatch = MagicMock()
            monkeypatch.setattr(
                "app.tasks.knowledge_tasks.index_document_task.apply_async", dispatch
            )

            @event.listens_for(engine, "before_cursor_execute")
            def lose_lease(conn, cursor, statement, parameters, context, executemany):
                nonlocal armed
                if not armed or not statement.startswith("UPDATE knowledge_documents"):
                    return
                armed = False
                lease.owned.return_value = False
                if completion == "replaced":
                    with Session(engine) as writer:
                        current = writer.get(KnowledgeDocument, doc_id)
                        current.index_generation += 1
                        current.index_status = DocumentIndexStatus.QUEUED
                        current.source_config = {
                            **current.source_config,
                            "new_owner_marker": True,
                            "_web_refresh": {"generation": current.index_generation},
                        }
                        writer.commit()

            if completion == "unchanged":
                assert asyncio.run(web_refresh.refresh_web_document(db, user, doc_id))[
                    "success"
                ]
            else:
                with pytest.raises(ValueError, match="superseded"):
                    asyncio.run(web_refresh.refresh_web_document(db, user, doc_id))
            db.expire_all()
            current = db.get(KnowledgeDocument, doc_id)
            assert current.source_config["published_generation"] == 2
            assert current.attachment_id == 11 and current.is_active
            dispatch.assert_not_called()
            if completion == "unchanged":
                assert current.index_status == DocumentIndexStatus.SUCCESS
                assert "_web_refresh" not in current.source_config
                assert current.source_config["webAutoUpdate"]["last_checked_at"]
            else:
                generation = 4 if completion == "replaced" else 3
                assert current.index_generation == generation
                assert current.index_status == DocumentIndexStatus.QUEUED
                assert current.source_config["_web_refresh"]["generation"] == generation
                if completion == "replaced":
                    assert current.source_config["new_owner_marker"] is True
    finally:
        engine.dispose()


def test_prepare_document_index_enqueue_schedules_new_generation(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(test_db, test_user, knowledge_base)
    previous_updated_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
        seconds=5
    )
    test_db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document.id).update(
        {KnowledgeDocument.updated_at: previous_updated_at},
        synchronize_session=False,
    )
    test_db.commit()

    decision = prepare_document_index_enqueue(test_db, document.id)

    test_db.refresh(document)
    assert decision.should_enqueue is True
    assert decision.generation == 1
    assert decision.reason == "scheduled"
    assert document.index_status == DocumentIndexStatus.QUEUED
    assert document.index_generation == 1
    assert document.updated_at > previous_updated_at


def test_prepare_document_index_enqueue_skips_when_generation_is_active(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=3,
    )

    decision = prepare_document_index_enqueue(test_db, document.id)

    assert decision.should_enqueue is False
    assert decision.reason == "already_in_progress"
    assert decision.generation == 3


def test_prepare_document_index_enqueue_recovers_stale_queued_generation(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=3,
    )
    test_db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document.id).update(
        {
            KnowledgeDocument.updated_at: datetime.now(timezone.utc).replace(
                tzinfo=None
            )
            - timedelta(seconds=settings.KNOWLEDGE_INDEX_STALE_QUEUED_SECONDS + 5)
        },
        synchronize_session=False,
    )
    test_db.commit()
    test_db.expire_all()

    decision = prepare_document_index_enqueue(test_db, document.id)

    test_db.refresh(document)
    assert decision.should_enqueue is True
    assert decision.reason == "scheduled_after_stale_recovery"
    assert decision.previous_status == DocumentIndexStatus.QUEUED
    assert decision.generation == 4
    assert document.index_status == DocumentIndexStatus.QUEUED
    assert document.index_generation == 4


def test_prepare_document_index_enqueue_does_not_expire_indexing_by_updated_at(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=6,
    )
    test_db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document.id).update(
        {
            KnowledgeDocument.updated_at: datetime.now(timezone.utc).replace(
                tzinfo=None
            )
            - timedelta(seconds=settings.KNOWLEDGE_INDEX_STALE_INDEXING_SECONDS + 5)
        },
        synchronize_session=False,
    )
    test_db.commit()
    test_db.expire_all()

    decision = prepare_document_index_enqueue(test_db, document.id)

    test_db.refresh(document)
    assert decision.should_enqueue is False
    assert decision.reason == "already_in_progress"
    assert decision.previous_status == DocumentIndexStatus.INDEXING
    assert decision.generation == 6
    assert document.index_status == DocumentIndexStatus.INDEXING
    assert document.index_generation == 6


def test_prepare_document_index_enqueue_skips_success_without_override(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        index_generation=2,
    )

    decision = prepare_document_index_enqueue(test_db, document.id)

    assert decision.should_enqueue is False
    assert decision.reason == "already_indexed"
    assert decision.generation == 2


def test_prepare_document_index_enqueue_can_replace_active_generation(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=4,
    )
    previous_updated_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
        seconds=5
    )
    test_db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document.id).update(
        {KnowledgeDocument.updated_at: previous_updated_at},
        synchronize_session=False,
    )
    test_db.commit()

    decision = prepare_document_index_enqueue(
        test_db,
        document.id,
        replace_active=True,
    )

    test_db.refresh(document)
    assert decision.should_enqueue is True
    assert decision.generation == 5
    assert document.index_status == DocumentIndexStatus.QUEUED
    assert document.index_generation == 5
    assert document.updated_at > previous_updated_at


def test_prepare_document_index_enqueue_allows_success_override(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        index_generation=4,
    )

    decision = prepare_document_index_enqueue(
        test_db,
        document.id,
        allow_if_success=True,
    )

    test_db.refresh(document)
    assert decision.should_enqueue is True
    assert decision.previous_status == DocumentIndexStatus.SUCCESS
    assert decision.generation == 5
    assert document.index_status == DocumentIndexStatus.QUEUED
    assert document.index_generation == 5


def test_mark_document_index_started_skips_stale_generation(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=2,
    )

    decision = mark_document_index_started(
        test_db,
        document_id=document.id,
        generation=1,
    )

    assert decision.should_execute is False
    assert decision.reason == "stale_generation"


def test_mark_document_index_started_skips_not_indexed_document(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.NOT_INDEXED,
        index_generation=0,
    )

    decision = mark_document_index_started(
        test_db,
        document_id=document.id,
        generation=0,
    )

    assert decision.should_execute is False
    assert decision.reason == "not_scheduled"


def test_web_index_redelivery_cannot_restart_an_inflight_physical_version(
    test_db: Session, test_user: User
):
    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=2,
    )
    document.source_type = "web"
    document.source_config = {
        "published_generation": 1,
        "_web_refresh": {
            "generation": 2,
            "attachment_id": 22,
            "previous_index_status": "success",
        },
    }
    test_db.commit()
    rejected = mark_document_index_started(
        test_db, document.id, 2, submission_id="wrong", publication_attachment_id=23
    )
    assert not rejected.should_execute and rejected.reason == "stale_publication"
    assert mark_document_index_started(
        test_db, document.id, 2, submission_id="first", publication_attachment_id=22
    ).should_execute
    redelivery = mark_document_index_started(test_db, document.id, 2)
    assert not redelivery.should_execute
    assert redelivery.reason == "already_in_progress"
    test_db.refresh(document)
    assert document.index_status == DocumentIndexStatus.INDEXING
    assert document.source_config["published_generation"] == 1


def test_mark_document_index_started_updates_timestamp_on_success(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=2,
    )
    previous_updated_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
        seconds=5
    )
    test_db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document.id).update(
        {KnowledgeDocument.updated_at: previous_updated_at},
        synchronize_session=False,
    )
    test_db.commit()

    decision = mark_document_index_started(
        test_db,
        document_id=document.id,
        generation=2,
    )

    test_db.refresh(document)
    assert decision.should_execute is True
    assert decision.reason == "started"
    assert document.index_status == DocumentIndexStatus.INDEXING
    assert document.updated_at > previous_updated_at


def test_mark_document_index_succeeded_only_updates_active_generation(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=2,
    )

    finalized = mark_document_index_succeeded(
        test_db,
        document_id=document.id,
        generation=1,
        chunks={"total_count": 8},
        chunk_storage_enabled=True,
    )

    test_db.refresh(document)
    assert finalized is False
    assert document.index_status == DocumentIndexStatus.QUEUED
    assert document.index_generation == 2


def test_mark_document_index_succeeded_refuses_a_deleted_document(
    test_db: Session, test_user: User
):
    """A write that finishes after the delete cannot finalize.

    This is the end state of the deletion race: the delete holds the document
    row until it commits, so an in-flight index completion arrives after the row
    is gone. The guarded update then matches nothing, which is what routes the
    task into the late-index compensation instead of a successful write, and the
    removed reference stays unqueryable.
    """
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    document_id = document.id
    test_db.delete(document)
    test_db.commit()

    finalized = mark_document_index_succeeded(
        test_db,
        document_id=document_id,
        generation=3,
        chunks={"total_count": 4},
        chunk_storage_enabled=True,
    )

    assert finalized is False


def test_lock_document_row_refreshes_the_row_before_deletion(
    test_db: Session, test_user: User
):
    """The delete re-reads the row under a lock instead of trusting cached state.

    This is the read half of the deletion race: a row another writer advanced
    must reach the removal with its stored values, not the values an
    already-loaded instance still holds, and the same locking query is what
    blocks a concurrent indexing update until the delete commits.
    """
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.SUCCESS,
        index_generation=3,
    )
    document_id = document.id

    # Another writer advances the row while this Session keeps the old value.
    test_db.execute(
        update(KnowledgeDocument)
        .where(KnowledgeDocument.id == document_id)
        .values(index_generation=7)
        .execution_options(synchronize_session=False)
    )
    assert document.index_generation == 3

    locked = KnowledgeService._lock_document_row(test_db, document_id)

    assert locked is document
    assert locked.index_generation == 7


def test_mark_document_index_failed_persists_error_and_preserves_source_config(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=2,
    )
    document.source_config = {"converted_attachment_id": 99}
    test_db.commit()

    finalized = mark_document_index_failed(
        test_db,
        document.id,
        2,
        error=build_processing_error(
            stage=DocumentProcessingStage.INDEXING,
            code="indexing_failed",
            message="Document indexing failed. Please retry.",
            retryable=True,
            generation=2,
        ),
    )

    test_db.refresh(document)
    assert finalized is True
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.source_config["converted_attachment_id"] == 99
    assert document.processing_error_payload["code"] == "indexing_failed"
    assert document.processing_error_payload["generation"] == 2


def test_oversized_remote_row_finishes_as_nonretryable_index_failure(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=2,
    )
    document.source_config = {"converted_attachment_id": 99}
    test_db.commit()
    error = RemoteRagGatewayError(
        "Milvus row exceeds message budget; content was not truncated",
        code="milvus_row_too_large",
        retryable=False,
        status_code=400,
        details={"serialized_bytes": 12000, "effective_budget_bytes": 8000},
    )

    finalized = mark_document_index_failed(
        test_db, document.id, 2, error=map_indexing_exception(error, generation=2)
    )

    test_db.refresh(document)
    assert finalized is True
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.source_config["converted_attachment_id"] == 99
    assert document.processing_error_payload["code"] == "milvus_row_too_large"
    assert document.processing_error_payload["retryable"] is False
    assert document.processing_error_payload["generation"] == 2


def test_failed_old_attempt_does_not_overwrite_another_sessions_new_generation() -> (
    None
):
    engine = create_engine("sqlite:///:memory:")
    KnowledgeDocument.__table__.create(engine)
    KnowledgeDocumentExternalSource.__table__.create(engine)
    try:
        with Session(engine, expire_on_commit=False) as old_worker:
            document = KnowledgeDocument(
                kind_id=1,
                user_id=1,
                name="external.md",
                file_extension="md",
                source_type="external",
                external_source=KnowledgeDocumentExternalSource(
                    kind_id=1,
                    external_provider="dingtalk",
                    external_resource_id="source",
                ),
                index_status=DocumentIndexStatus.QUEUED,
                index_generation=1,
            )
            old_worker.add(document)
            old_worker.commit()

            with Session(engine) as new_worker:
                current = new_worker.get(KnowledgeDocument, document.id)
                current.index_generation = 2
                new_worker.commit()

            # The old worker still holds the document from before the provider call.
            assert document.index_generation == 1
            finalized = mark_document_index_failed(old_worker, document.id, 1)

            assert finalized is False
            old_worker.refresh(document)
            assert document.index_generation == 2
            assert document.index_status == DocumentIndexStatus.QUEUED
            assert document.processing_error_payload is None
    finally:
        engine.dispose()


def test_new_generation_clears_processing_error_and_preserves_source_config(
    test_db: Session, test_user: User
):
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.FAILED,
        index_generation=2,
    )
    document.source_config = {
        "converted_attachment_id": 99,
        "processing_error": {"code": "old"},
    }
    test_db.commit()

    decision = prepare_document_index_enqueue(test_db, document.id)

    test_db.refresh(document)
    assert decision.should_enqueue is True
    assert document.index_generation == 3
    assert document.processing_error_payload is None
    assert document.source_config["converted_attachment_id"] == 99


def test_stale_handoff_cannot_replace_a_newer_attempt(
    test_db: Session, test_user: User
) -> None:
    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=4,
    )

    decision = prepare_document_index_enqueue(
        test_db, document.id, replace_active=True, expected_generation=2
    )

    assert decision.should_enqueue is False
    assert decision.reason == "stale_generation"
    test_db.refresh(document)
    assert document.index_generation == 4
    assert document.index_status == DocumentIndexStatus.QUEUED


class TestBeginExternalImportAttempt:
    def _create_external_document(
        self,
        test_db: Session,
        test_user: User,
        knowledge_base: Kind,
        *,
        index_status: DocumentIndexStatus = DocumentIndexStatus.QUEUED,
        index_generation: int = 2,
        with_identity: bool = True,
        with_error: bool = True,
    ) -> KnowledgeDocument:
        document = KnowledgeDocument(
            kind_id=knowledge_base.id,
            attachment_id=0,
            name="external.md",
            file_extension="md",
            file_size=10,
            user_id=test_user.id,
            source_type="external",
            external_source=(
                KnowledgeDocumentExternalSource(
                    kind_id=knowledge_base.id,
                    external_provider="dingtalk",
                    external_resource_id="a" * 32,
                )
                if with_identity
                else None
            ),
            index_status=index_status,
            index_generation=index_generation,
        )
        if with_error:
            document.set_processing_error_payload(
                {
                    "stage": "system",
                    "code": "external_import_failed",
                    "message": "failed",
                    "retryable": True,
                    "generation": index_generation,
                    "occurred_at": "2026-08-26T00:00:00Z",
                }
            )
        test_db.add(document)
        test_db.commit()
        test_db.refresh(document)
        return document

    def test_claims_next_generation_and_requeues(
        self, test_db: Session, test_user: User
    ):
        from app.services.knowledge.index_state_machine import (
            begin_external_import_attempt,
        )

        knowledge_base = _create_knowledge_base(test_db, test_user)
        document = self._create_external_document(test_db, test_user, knowledge_base)

        decision = begin_external_import_attempt(test_db, document.id, 2)

        assert decision.should_execute is True
        assert decision.generation == 3
        test_db.refresh(document)
        assert document.index_generation == 3
        assert document.index_status == DocumentIndexStatus.QUEUED
        assert document.processing_error_payload is None

    def test_skips_missing_document(self, test_db: Session, test_user: User):
        from app.services.knowledge.index_state_machine import (
            begin_external_import_attempt,
        )

        decision = begin_external_import_attempt(test_db, 999999, 2)

        assert decision.should_execute is False
        assert decision.reason == "document_not_found"

    def test_skips_document_without_external_identity(
        self, test_db: Session, test_user: User
    ):
        from app.services.knowledge.index_state_machine import (
            begin_external_import_attempt,
        )

        knowledge_base = _create_knowledge_base(test_db, test_user)
        document = self._create_external_document(
            test_db, test_user, knowledge_base, with_identity=False
        )

        decision = begin_external_import_attempt(test_db, document.id, 2)

        assert decision.should_execute is False
        assert decision.reason == "no_external_identity"
        test_db.refresh(document)
        assert document.index_generation == 2

    def test_skips_already_imported_document(self, test_db: Session, test_user: User):
        from app.services.knowledge.index_state_machine import (
            begin_external_import_attempt,
        )

        knowledge_base = _create_knowledge_base(test_db, test_user)
        document = self._create_external_document(
            test_db,
            test_user,
            knowledge_base,
            index_status=DocumentIndexStatus.SUCCESS,
            with_error=False,
        )

        decision = begin_external_import_attempt(test_db, document.id, 2)

        assert decision.should_execute is False
        assert decision.reason == "already_imported"
        test_db.refresh(document)
        assert document.index_status == DocumentIndexStatus.SUCCESS
        assert document.index_generation == 2

    def test_index_success_records_time_without_overwriting_source_health(
        self, test_db: Session, test_user: User
    ) -> None:
        from app.services.knowledge.index_state_machine import (
            mark_document_index_succeeded,
        )

        knowledge_base = _create_knowledge_base(test_db, test_user)
        document = self._create_external_document(
            test_db,
            test_user,
            knowledge_base,
            index_status=DocumentIndexStatus.INDEXING,
            with_error=False,
        )
        document.update_external_source_config(
            status="inaccessible", last_error="old failure"
        )
        test_db.commit()

        finalized = mark_document_index_succeeded(
            test_db, document.id, document.index_generation
        )

        assert finalized is True
        test_db.refresh(document)
        external = document.external_source_config
        assert external["status"] == "inaccessible"
        assert external["last_success_at"]
        assert external["last_error"] == "old failure"


def test_mark_document_index_succeeded_promotes_synced_external_version(
    test_db: Session, test_user: User
) -> None:
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=2,
    )
    document.source_type = "external"
    document.source_config = {
        "external": {
            "provider": "wiki",
            "title": "Runbook",
            "sync": {
                "enabled": True,
                "content_version": "2026-09-06T02:00:00Z",
                "indexed_version": "2026-09-06T01:00:00Z",
                "last_error_code": "previous_failure",
            },
        }
    }
    document.external_source = KnowledgeDocumentExternalSource(
        kind_id=knowledge_base.id,
        external_provider="wiki",
        external_resource_id="v1:conn-primary:42",
    )
    test_db.commit()
    document.updated_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
        seconds=5
    )
    test_db.commit()
    previous_updated_at = document.updated_at

    finalized = mark_document_index_succeeded(test_db, document.id, 2)

    test_db.refresh(document)
    sync = document.source_config["external"]["sync"]
    assert finalized is True
    assert sync["indexed_version"] == "2026-09-06T02:00:00Z"
    assert sync["last_synced_at"]
    assert "last_error_code" not in sync
    assert document.updated_at > previous_updated_at
    assert document.updated_at != datetime(2026, 9, 6, 2)


def _create_synced_refresh_document(
    test_db: Session,
    test_user: User,
    *,
    index_status: DocumentIndexStatus,
) -> KnowledgeDocument:
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        is_active=True,
        index_status=index_status,
    )
    document.attachment_id = 111
    document.source_type = "external"
    document.source_config = {
        "processing_error": {
            "stage": "indexing",
            "code": "previous_index_failure",
            "message": "Previous indexing failed",
            "retryable": True,
            "generation": 0,
            "occurred_at": "2026-09-01T00:00:00Z",
        },
        "external": {
            "provider": "wiki",
            "title": "Runbook",
            "sync": {
                "enabled": True,
                "content_version": "v1",
                "indexed_version": "v1",
            },
        },
    }
    document.external_source = KnowledgeDocumentExternalSource(
        kind_id=knowledge_base.id,
        external_provider="wiki",
        external_resource_id="v1:conn-primary:42",
    )
    test_db.commit()
    test_db.refresh(document)
    return document


def test_failed_external_refresh_restores_previous_body_and_failed_state(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = _create_synced_refresh_document(
        test_db,
        test_user,
        index_status=DocumentIndexStatus.FAILED,
    )
    cleanup = MagicMock()
    monkeypatch.setattr(
        "app.services.knowledge.attachment_cleanup.delete_attachment_best_effort",
        cleanup,
    )

    prepared = prepare_external_refresh_enqueue(test_db, document.id)
    attempt = begin_external_import_attempt(
        test_db,
        document.id,
        prepared.generation,
    )
    test_db.refresh(document)
    source_config = dict(document.source_config)
    external = dict(source_config["external"])
    sync = dict(external["sync"])
    sync["content_version"] = "v2"
    external["sync"] = sync
    source_config["external"] = external
    document.source_config = source_config
    document.attachment_id = 222
    document.file_size = 200
    document.index_status = DocumentIndexStatus.INDEXING
    test_db.commit()

    finalized = mark_document_index_failed(
        test_db,
        document.id,
        attempt.generation,
        error=build_processing_error(
            stage=DocumentProcessingStage.INDEXING,
            code="indexing_failed",
            message="New body indexing failed",
            retryable=True,
            generation=attempt.generation,
        ),
    )

    test_db.refresh(document)
    assert finalized is True
    assert document.attachment_id == 111
    assert document.file_size == 1024
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.processing_error_payload["code"] == "previous_index_failure"
    assert document.external_source_config["sync"]["content_version"] == "v1"
    assert document.external_source_config["status"] == "sync_error"
    assert "_pending_external_refresh" not in document.source_config
    cleanup.assert_called_once_with(
        test_db,
        test_user.id,
        222,
        retry_orphan_cleanup=True,
    )


def test_successful_external_refresh_reaps_previous_body_after_finalization(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = _create_synced_refresh_document(
        test_db,
        test_user,
        index_status=DocumentIndexStatus.SUCCESS,
    )
    document.clear_processing_error_payload()
    test_db.commit()
    cleanup = MagicMock()
    monkeypatch.setattr(
        "app.services.knowledge.attachment_cleanup.delete_attachment_best_effort",
        cleanup,
    )

    prepared = prepare_external_refresh_enqueue(test_db, document.id)
    attempt = begin_external_import_attempt(
        test_db,
        document.id,
        prepared.generation,
    )
    test_db.refresh(document)
    source_config = dict(document.source_config)
    external = dict(source_config["external"])
    sync = dict(external["sync"])
    sync["content_version"] = "v2"
    external["sync"] = sync
    source_config["external"] = external
    document.source_config = source_config
    document.attachment_id = 222
    document.index_status = DocumentIndexStatus.INDEXING
    test_db.commit()

    finalized = mark_document_index_succeeded(
        test_db,
        document.id,
        attempt.generation,
    )

    test_db.refresh(document)
    assert finalized is True
    assert document.attachment_id == 222
    assert document.index_status == DocumentIndexStatus.SUCCESS
    assert document.external_source_config["sync"]["indexed_version"] == "v2"
    assert "_pending_external_refresh" not in document.source_config
    cleanup.assert_called_once_with(
        test_db,
        test_user.id,
        111,
        retry_orphan_cleanup=True,
    )


@pytest.mark.parametrize("via_scanner", [False, True])
def test_runtime_replacement_failure_keeps_new_body_after_deletion_started(
    test_db, test_user, monkeypatch, via_scanner
):
    from app.api.endpoints.internal.index_callback import index_callback
    from shared.models.knowledge_runtime_protocol import RemoteIndexUpdate

    document = _create_synced_refresh_document(
        test_db, test_user, index_status=DocumentIndexStatus.SUCCESS
    )
    cleanup = MagicMock()
    monkeypatch.setattr(
        "app.services.knowledge.attachment_cleanup.delete_attachment_best_effort",
        cleanup,
    )
    prepared = prepare_external_refresh_enqueue(test_db, document.id)
    attempt = begin_external_import_attempt(test_db, document.id, prepared.generation)
    document.attachment_id = 222
    document.index_status = DocumentIndexStatus.INDEXING
    test_db.commit()
    generation = attempt.generation

    index_callback(
        document.id, RemoteIndexUpdate(event="replace", generation=generation), test_db
    )
    assert document.is_active is False
    if via_scanner:
        from contextlib import nullcontext

        from app.tasks.knowledge_tasks import scan_stale_index_tasks

        monkeypatch.setattr(
            "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
        )
        monkeypatch.setattr(
            "app.services.knowledge.index_lease.missing_index_leases",
            lambda attempts: set(attempts),
        )
        assert scan_stale_index_tasks.run()["marked_count"] == 1
    else:
        index_callback(
            document.id,
            RemoteIndexUpdate(event="failure", generation=generation),
            test_db,
        )

    test_db.refresh(document)
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.is_active is False
    assert document.attachment_id == 222
    assert "_pending_external_refresh" not in document.source_config
    cleanup.assert_called_once_with(
        test_db, test_user.id, 111, retry_orphan_cleanup=True
    )


def test_external_refresh_recovers_abandoned_snapshot_before_retry(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = _create_synced_refresh_document(
        test_db,
        test_user,
        index_status=DocumentIndexStatus.SUCCESS,
    )
    document.clear_processing_error_payload()
    test_db.commit()
    cleanup = MagicMock()
    monkeypatch.setattr(
        "app.services.knowledge.attachment_cleanup.delete_attachment_best_effort",
        cleanup,
    )

    prepared = prepare_external_refresh_enqueue(test_db, document.id)
    attempt = begin_external_import_attempt(
        test_db,
        document.id,
        prepared.generation,
    )
    test_db.refresh(document)
    source_config = dict(document.source_config)
    external = dict(source_config["external"])
    sync = dict(external["sync"])
    sync["content_version"] = "v2"
    external["sync"] = sync
    source_config["external"] = external
    document.source_config = source_config
    document.attachment_id = 222
    document.index_status = DocumentIndexStatus.INDEXING
    test_db.commit()
    from contextlib import nullcontext

    from app.tasks.knowledge_tasks import scan_stale_index_tasks

    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
    )
    monkeypatch.setattr(
        "app.services.knowledge.index_lease.missing_index_leases",
        lambda attempts: set(attempts),
    )
    assert scan_stale_index_tasks.run()["marked_count"] == 1

    retried = prepare_external_refresh_enqueue(test_db, document.id)

    test_db.refresh(document)
    assert retried.should_enqueue is True
    assert retried.reason == "scheduled"
    assert retried.generation == attempt.generation + 1
    assert document.attachment_id == 111
    assert document.index_status == DocumentIndexStatus.QUEUED
    assert document.external_source_config["sync"]["content_version"] == "v1"
    snapshot = document.source_config["_pending_external_refresh"]
    assert snapshot["generation"] == retried.generation
    assert snapshot["previous_attachment_id"] == 111
    cleanup.assert_called_once_with(
        test_db,
        test_user.id,
        222,
        retry_orphan_cleanup=True,
    )


@pytest.mark.parametrize("chunk_storage_enabled", [False, True])
def test_index_success_persists_qa_metadata_without_requiring_chunk_storage(
    test_db: Session, test_user: User, chunk_storage_enabled: bool
) -> None:
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=1,
    )
    chunks = {
        "items": [{"content": "Q: question\nA: private answer"}],
        "total_count": 1,
        "splitter_type": "qa",
        "splitter_subtype": "qa_pair",
        "qa_pair_count": 1,
    }

    assert mark_document_index_succeeded(
        test_db,
        document.id,
        1,
        chunks=chunks,
        chunk_storage_enabled=chunk_storage_enabled,
    )

    test_db.refresh(document)
    assert document.chunks == (
        chunks
        if chunk_storage_enabled
        else {
            "splitter_subtype": "qa_pair",
            "qa_pair_count": 1,
        }
    )


@pytest.mark.parametrize(
    "chunks", [None, {"splitter_subtype": None, "qa_pair_count": 0}]
)
def test_successful_reindex_replaces_old_qa_metadata_without_chunk_storage(
    test_db: Session, test_user: User, chunks: dict | None
) -> None:
    knowledge_base = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        knowledge_base,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=2,
    )
    document.chunks = {
        "items": [{"content": "old chunk body"}],
        "splitter_subtype": "qa_pair",
        "qa_pair_count": 1,
    }
    test_db.commit()

    assert mark_document_index_succeeded(test_db, document.id, 2, chunks=chunks)

    test_db.refresh(document)
    assert document.chunks == chunks


def test_scanner_recovers_first_inactive_queued_attempt(
    test_db, test_user, monkeypatch
):
    from contextlib import nullcontext

    from app.services.knowledge import index_state_machine
    from app.tasks.knowledge_tasks import scan_stale_index_tasks

    kb = _create_knowledge_base(test_db, test_user)
    doc = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=1,
    )
    expired_now = doc.updated_at + timedelta(
        seconds=settings.KNOWLEDGE_INDEX_STALE_QUEUED_SECONDS + 1
    )
    monkeypatch.setattr(
        index_state_machine, "database_datetime_now", lambda: expired_now
    )
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
    )

    scan_stale_index_tasks.run()

    test_db.refresh(doc)
    assert doc.index_status == DocumentIndexStatus.FAILED
    assert doc.is_active is False
    assert doc.index_generation == 1


def test_scanner_does_not_fail_worker_that_started_after_snapshot(
    test_db, test_user, monkeypatch
):
    from contextlib import nullcontext

    from app.services.knowledge import index_state_machine
    from app.tasks.knowledge_tasks import scan_stale_index_tasks

    kb = _create_knowledge_base(test_db, test_user)
    doc = _create_document(
        test_db,
        test_user,
        kb,
        is_active=True,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=1,
    )
    expired_now = doc.updated_at + timedelta(
        seconds=settings.KNOWLEDGE_INDEX_STALE_QUEUED_SECONDS + 1
    )
    moved = False

    def clock():
        nonlocal moved
        if not moved:
            moved = True
            assert mark_document_index_started(test_db, doc.id, 1).should_execute
            return expired_now
        return doc.updated_at + timedelta(seconds=1)

    monkeypatch.setattr(index_state_machine, "database_datetime_now", clock)
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
    )

    scan_stale_index_tasks.run()

    test_db.refresh(doc)
    assert doc.index_status == DocumentIndexStatus.INDEXING
    assert doc.index_generation == 1


@pytest.mark.parametrize("leased_only", [False, True])
@pytest.mark.parametrize("redis_state", ["live", "missing", "unavailable"])
def test_scanner_uses_index_lease_even_when_business_timestamp_changes(
    test_db,
    test_user,
    monkeypatch,
    redis_state,
    leased_only,
):
    from contextlib import nullcontext

    from redis.exceptions import RedisError

    from app.models.knowledge import INDEX_SUBMISSION_KEY
    from app.tasks.knowledge_tasks import scan_stale_index_tasks

    kb = _create_knowledge_base(test_db, test_user)
    doc = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    if leased_only:
        doc.source_config = {INDEX_SUBMISSION_KEY: "submission"}
        _create_document(
            test_db, test_user, kb, index_status=DocumentIndexStatus.INDEXING
        )
    if redis_state != "missing":
        doc.updated_at = datetime(2025, 10, 1)
    test_db.commit()
    client = MagicMock()
    if redis_state == "unavailable":
        client.mget.side_effect = RedisError("connection lost")
    else:
        client.mget.return_value = ["lease" if redis_state == "live" else None]
    monkeypatch.setattr("app.services.knowledge.index_lease._client", lambda: client)
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
    )

    assert scan_stale_index_tasks.run(leased_only=leased_only) == {
        "scanned_count": 1,
        "marked_count": int(redis_state == "missing"),
    }
    test_db.refresh(doc)
    assert doc.index_status == (
        DocumentIndexStatus.FAILED
        if redis_state == "missing"
        else DocumentIndexStatus.INDEXING
    )
    key = f"wegent:knowledge:index-lease:{doc.id}:3"
    if leased_only:
        key += ":submission"
    client.mget.assert_called_once_with([key])


def test_scanner_cannot_apply_an_expired_lease_to_a_requeued_submission(
    test_db, test_user, monkeypatch
):
    from contextlib import nullcontext

    from app.services.knowledge import index_state_machine as states
    from app.tasks.knowledge_tasks import scan_stale_index_tasks

    kb = _create_knowledge_base(test_db, test_user)
    doc = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.QUEUED,
        index_generation=3,
    )
    doc_id = doc.id
    assert states.mark_document_index_started(
        test_db, doc_id, 3, submission_id="original"
    ).should_execute

    def expired_lease(attempts):
        assert attempts == [(doc_id, 3, "original")]
        assert states.requeue_unaccepted_index(test_db, doc_id, 3)
        assert states.mark_document_index_started(
            test_db, doc_id, 3, submission_id="replacement"
        ).should_execute
        return set(attempts)

    monkeypatch.setattr(
        "app.services.knowledge.index_lease.missing_index_leases", expired_lease
    )
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
    )
    assert scan_stale_index_tasks.run()["marked_count"] == 0
    test_db.refresh(doc)
    assert doc.index_status == DocumentIndexStatus.INDEXING


@pytest.mark.parametrize("renewed", [False, True])
def test_index_heartbeat_preserves_business_updated_at(
    test_db,
    test_user,
    monkeypatch,
    renewed,
):
    from fastapi import HTTPException

    from app.api.endpoints.internal.index_callback import index_callback
    from app.models.knowledge import INDEX_SUBMISSION_KEY
    from shared.models.knowledge_runtime_protocol import RemoteIndexUpdate

    kb = _create_knowledge_base(test_db, test_user)
    doc = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    doc.updated_at = datetime(2025, 10, 1)
    doc.source_config = {INDEX_SUBMISSION_KEY: "live-submission"}
    test_db.commit()
    client = MagicMock()
    client.expire.return_value = renewed
    monkeypatch.setattr("app.services.knowledge.index_lease._client", lambda: client)

    update = RemoteIndexUpdate(event="heartbeat", generation=3)
    if renewed:
        assert index_callback(doc.id, update, test_db).status_code == 204
    else:
        with pytest.raises(HTTPException) as rejected:
            index_callback(doc.id, update, test_db)
        assert (rejected.value.status_code, rejected.value.detail) == (
            409,
            "inactive_attempt",
        )
    client.expire.assert_called_once_with(
        f"wegent:knowledge:index-lease:{doc.id}:3:live-submission",
        settings.KNOWLEDGE_INDEX_STALE_INDEXING_SECONDS,
    )
    client.set.assert_not_called()
    test_db.refresh(doc)
    assert doc.updated_at == datetime(2025, 10, 1)


def test_runtime_success_reuses_document_read_and_enqueues_summary_as_owner(
    test_db, test_user, monkeypatch
):
    from sqlalchemy import event

    from app.api.endpoints.internal.index_callback import index_callback
    from shared.models.knowledge_runtime_protocol import RemoteIndexUpdate

    kb = _create_knowledge_base(test_db, test_user)
    kb.json = {**kb.json, "spec": {**kb.json["spec"], "summaryEnabled": True}}
    doc = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    doc.chunks = {"items": [{"content": "previous chunks"}]}
    test_db.commit()
    doc_id = doc.id
    user_id, user_name = test_user.id, test_user.user_name
    enqueue = MagicMock()
    monkeypatch.setattr(settings, "SUMMARY_ENABLED", True)
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks._enqueue_document_summary_task", enqueue
    )
    statements = []

    def capture(_conn, _cursor, statement, *_):
        sql = statement.lower()
        if sql.lstrip().startswith(
            "select"
        ) and "from knowledge_documents " in sql.replace("\n", " "):
            statements.append(sql)

    connection = test_db.get_bind()
    event.listen(connection, "before_cursor_execute", capture)
    try:
        result = index_callback(
            doc_id,
            RemoteIndexUpdate(
                event="success",
                generation=3,
                trigger_summary=True,
                summary_actor_user_id=user_id + 1000,
            ),
            test_db,
        )
    finally:
        event.remove(connection, "before_cursor_execute", capture)
    assert result.status_code == 204
    assert len(statements) == 1
    assert "knowledge_documents.chunks" not in statements[0]
    enqueue.assert_called_once_with(
        document_id=doc_id, user_id=user_id, user_name=user_name
    )
    test_db.refresh(doc)
    assert doc.index_status == DocumentIndexStatus.SUCCESS


@pytest.mark.parametrize(
    "invalidate",
    [
        "disable",
        "kb_off",
        "global_off",
        "kb_deleted",
        "requester_inactive",
        "url",
        "splitter",
        "lease",
        "generation",
    ],
)
def test_web_publication_refuses_invalidated_candidate(
    test_db, test_user, invalidate, monkeypatch
):
    from app.services.knowledge.web_publication import (
        config_fingerprint,
        publish_candidate,
    )

    monkeypatch.setattr(settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    kb = _create_knowledge_base(test_db, test_user)
    kb.json = {"spec": {"webAutoUpdateEnabled": True}}
    document = _create_document(
        test_db,
        test_user,
        kb,
        is_active=True,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    document.source_type = "web"
    document.attachment_id = 11
    document.chunks = {"items": [{"content": "published body"}]}
    document.source_config = {"url": "https://example.com", "published_generation": 2}
    test_db.commit()
    candidate = {
        "generation": 3,
        "attachment_id": 22,
        "file_size": 2,
        "previous_index_status": "success",
        "url": "https://example.com",
        "automatic": True,
        "requested_by": test_user.id,
        "metadata": {},
        "content_hash": "new-hash",
        "config_fingerprint": config_fingerprint(kb, document, test_db),
    }
    document.source_config = {**document.source_config, "_web_refresh": candidate}
    if invalidate == "disable":
        document.is_active, document.status = False, "disabled"
    elif invalidate == "kb_off":
        kb.json = {"spec": {"webAutoUpdateEnabled": False}}
    elif invalidate == "global_off":
        monkeypatch.setattr(settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", False)
    elif invalidate == "kb_deleted":
        kb.is_active = False
    elif invalidate == "requester_inactive":
        test_user.is_active = False
    elif invalidate == "url":
        document.source_config = {
            **document.source_config,
            "url": "https://changed.example",
        }
    elif invalidate == "splitter":
        document.splitter_config = {"chunk_size": 777}
    elif invalidate == "generation":
        document.index_generation = 4
    test_db.commit()
    lease = MagicMock()
    lease.owned.return_value = invalidate != "lease"

    assert not publish_candidate(
        test_db,
        document_id=document.id,
        generation=3,
        chunks={"items": [{"content": "candidate"}]},
        lease=lease,
    )
    test_db.refresh(document)
    assert document.attachment_id == 11
    assert document.source_config["published_generation"] == 2
    assert document.chunks["items"][0]["content"] == "published body"
    if invalidate == "disable":
        assert not document.is_active and document.status == "disabled"
    if invalidate == "lease":
        # A previous owner must not abandon the candidate now owned elsewhere.
        assert document.source_config["_web_refresh"] == candidate
        assert document.index_status == DocumentIndexStatus.INDEXING


def test_web_publication_is_idempotent_and_failure_keeps_user_disabled(
    test_db, test_user, monkeypatch
):
    from app.services.knowledge.web_publication import (
        config_fingerprint,
        publish_candidate,
    )

    monkeypatch.setattr(settings, "CHUNK_STORAGE_ENABLED", True)
    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        kb,
        is_active=True,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
    )
    document.source_type = "web"
    document.source_config = {
        "url": "https://example.com",
        "webAutoUpdate": {"last_error_code": "refresh_failed"},
    }
    document.summary = {"content": "old summary"}
    test_db.commit()
    document.source_config = {
        **document.source_config,
        "_web_refresh": {
            "generation": 3,
            "attachment_id": 22,
            "file_size": 2,
            "previous_index_status": "success",
            "url": "https://example.com",
            "automatic": False,
            "requested_by": test_user.id,
            "metadata": {},
            "content_hash": "new-hash",
            "config_fingerprint": config_fingerprint(kb, document, test_db),
        },
    }
    test_db.commit()
    lease = MagicMock()
    lease.owned.return_value = True
    assert publish_candidate(
        test_db,
        document_id=document.id,
        generation=3,
        chunks={"items": [{"content": "好"}]},
        lease=lease,
    )
    assert document.summary is None
    assert document.attachment_id == 22
    assert "last_error_code" not in document.source_config["webAutoUpdate"]
    assert publish_candidate(
        test_db, document_id=document.id, generation=3, chunks=None, lease=None
    )
    assert document.chunks["items"][0]["content"] == "好"

    document.index_generation = 4
    document.index_status = DocumentIndexStatus.INDEXING
    document.is_active, document.status = False, "disabled"
    document.source_config = {
        **document.source_config,
        "_web_refresh": {"generation": 4, "previous_index_status": "success"},
    }
    test_db.commit()
    assert mark_document_index_failed(test_db, document.id, 4)
    assert document.attachment_id == 22
    assert document.source_config["published_generation"] == 3
    assert not document.is_active and document.status == "disabled"


@pytest.mark.parametrize("previous_status", ["not_indexed", "failed"])
@pytest.mark.parametrize(
    "user_choice", [None, "disabled", "enabled", "disable_inflight"]
)
def test_first_web_publication_respects_readiness_and_explicit_status(
    test_db, test_user, previous_status, user_choice
):
    from app.models.knowledge import DocumentStatus
    from app.schemas.knowledge import KnowledgeDocumentUpdate
    from app.services.knowledge.web_publication import (
        config_fingerprint,
        publish_candidate,
    )

    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db, test_user, kb, index_status=DocumentIndexStatus(previous_status)
    )
    document.source_type = "web"
    document.attachment_id = 11
    document.source_config = {"url": "https://example.com"}
    test_db.commit()
    if user_choice in {"disabled", "enabled"}:
        KnowledgeService.update_document(
            test_db,
            document.id,
            test_user.id,
            KnowledgeDocumentUpdate(status=DocumentStatus(user_choice)),
        )
    decision = prepare_document_index_enqueue(test_db, document.id)
    document.source_config = {
        **document.source_config,
        "_web_refresh": {
            "generation": decision.generation,
            "attachment_id": 22,
            "file_size": 10,
            "previous_index_status": previous_status,
            "url": document.source_config["url"],
            "automatic": False,
            "requested_by": test_user.id,
            "user_state": {"is_active": document.is_active, "status": document.status},
            "user_status_override": document.source_config.get("web_user_status"),
            "metadata": {},
            "content_hash": "new-hash",
            "config_fingerprint": config_fingerprint(kb, document, test_db),
        },
    }
    test_db.commit()
    assert mark_document_index_started(
        test_db,
        document.id,
        decision.generation,
        submission_id="test-submission",
        publication_attachment_id=22,
    ).should_execute
    if user_choice == "disable_inflight":
        # This is a no-op status value change from the system's disabled default.
        KnowledgeService.update_document(
            test_db,
            document.id,
            test_user.id,
            KnowledgeDocumentUpdate(status=DocumentStatus.DISABLED),
        )
    lease = MagicMock()
    lease.owned.return_value = True
    published = publish_candidate(
        test_db,
        document_id=document.id,
        generation=decision.generation,
        chunks=None,
        lease=lease,
    )
    test_db.refresh(document)
    if user_choice == "disable_inflight":
        assert not published
        assert document.status == "disabled"
        assert not document.is_active
        assert document.attachment_id == 11
        assert document.index_status.value == previous_status
        assert "published_generation" not in document.source_config
        return
    assert published
    assert document.index_status == DocumentIndexStatus.SUCCESS
    assert document.is_active
    assert document.status == ("disabled" if user_choice == "disabled" else "enabled")
    if user_choice == "disabled":
        KnowledgeService.update_document(
            test_db,
            document.id,
            test_user.id,
            KnowledgeDocumentUpdate(status=DocumentStatus.ENABLED),
        )
    assert test_db.query(KnowledgeDocument.id).filter(
        KnowledgeDocument.id == document.id,
        KnowledgeDocument.is_active.is_(True),
        KnowledgeDocument.status == "enabled",
    ).first() == (document.id,)


def test_first_unversioned_web_index_also_preserves_explicit_disable(
    test_db, test_user
):
    from app.models.knowledge import DocumentStatus
    from app.schemas.knowledge import KnowledgeDocumentUpdate

    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=1,
    )
    document.source_type = "web"
    test_db.commit()
    KnowledgeService.update_document(
        test_db,
        document.id,
        test_user.id,
        KnowledgeDocumentUpdate(status=DocumentStatus.DISABLED),
    )
    assert mark_document_index_succeeded(test_db, document.id, 1)
    test_db.refresh(document)
    assert document.is_active
    assert document.status == "disabled"


@pytest.mark.parametrize("published", [False, True])
def test_stale_web_takeover_restores_terminal_status_without_candidate(
    test_db, test_user, monkeypatch, published
):
    emit = MagicMock()
    monkeypatch.setattr(
        "shared.event_reporting.catalogs.knowledge.emit_index_event", emit
    )

    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db, test_user, kb, index_status=DocumentIndexStatus.INDEXING
    )
    document.source_type = "web"
    document.source_config = {"published_generation": 1} if published else {}
    test_db.commit()
    monkeypatch.setattr(
        "app.services.knowledge.index_state_machine._get_active_index_stale_reason",
        lambda doc: "stale_indexing",
    )
    decision = prepare_document_index_enqueue(
        test_db, document.id, allow_if_success=True
    )
    expected = DocumentIndexStatus.SUCCESS if published else DocumentIndexStatus.FAILED
    assert decision.previous_status == expected
    document.source_config = {
        **document.source_config,
        "_web_refresh": {
            "generation": decision.generation,
            "previous_index_status": decision.previous_status,
        },
    }
    test_db.commit()
    assert mark_document_index_failed(test_db, document.id, decision.generation)
    assert document.index_status == expected

    emit.assert_called_once()
    assert emit.call_args.args[0] == "knowledge.index.generation.terminal"
    assert emit.call_args.kwargs["status"] == "failure"


def test_crawl_cannot_revive_candidate_terminated_by_stale_scanner(
    test_db, test_user, monkeypatch
):
    from app.services.knowledge import web_refresh
    from app.services.web_scraper import ScrapedContent
    from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind

    kb = _create_knowledge_base(test_db, test_user)
    kb.json = {
        "spec": {
            "retrievalConfig": {
                "retriever_name": "store",
                "embedding_config": {"model_name": "embed"},
            }
        }
    }
    test_db.add_all(
        [
            retriever_kind(test_user.id, "store"),
            embedding_model_kind(test_user.id, "embed"),
        ]
    )
    document = _create_document(
        test_db, test_user, kb, is_active=True, index_status=DocumentIndexStatus.SUCCESS
    )
    document.source_type = "web"
    document.source_config = {"url": "https://example.org"}
    test_db.commit()
    lease = MagicMock()
    lease.owned.return_value = True
    monkeypatch.setattr(
        web_refresh.distributed_lock,
        "owned_watchdog_context",
        lambda *a, **kw: nullcontext(lease),
    )

    async def fetch(url):
        assert mark_document_index_failed(
            test_db, document.id, document.index_generation
        )
        return ScrapedContent(url=url, success=True, content="Changed body")

    monkeypatch.setattr(web_refresh, "scrape_with_domain_lease", fetch)
    dispatch = MagicMock()
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.index_document_task.apply_async", dispatch
    )
    with pytest.raises(ValueError, match="superseded"):
        asyncio.run(web_refresh.refresh_web_document(test_db, test_user, document.id))
    assert document.index_status == DocumentIndexStatus.SUCCESS
    assert "_web_refresh" not in document.source_config
    dispatch.assert_not_called()


@pytest.mark.parametrize(
    "publication", ["versioned", "legacy", "none", "disabled", "disabled_success"]
)
def test_web_selection_uses_the_served_publication_while_refreshing(
    test_db, test_user, publication
):
    from app.services.knowledge.knowledge_service import (
        KnowledgeDocumentScopeValidationError,
    )

    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(
        test_db, test_user, kb, is_active=True, index_status=DocumentIndexStatus.QUEUED
    )
    document.source_type = "web"
    document.source_config = (
        {"published_generation": 1}
        if publication != "legacy"
        else {"_web_refresh": {"previous_index_status": "success"}}
    )
    if publication == "none":
        document.source_config = {}
    if publication in {"disabled", "disabled_success"}:
        document.status = "disabled"
    if publication == "disabled_success":
        document.index_status = DocumentIndexStatus.SUCCESS
    test_db.commit()
    arguments = {
        "knowledge_base_id": kb.id,
        "user_id": test_user.id,
        "document_ids": [document.id],
    }
    if publication in {"none", "disabled", "disabled_success"}:
        with pytest.raises(KnowledgeDocumentScopeValidationError):
            KnowledgeService.resolve_usable_document_ids(test_db, **arguments)
    else:
        assert KnowledgeService.resolve_usable_document_ids(test_db, **arguments) == [
            document.id
        ]


@pytest.mark.parametrize("reject_after_lock", [False, True])
def test_rejected_web_status_update_releases_its_transaction(
    test_db, test_user, monkeypatch, reject_after_lock
):
    from app.schemas.knowledge import DocumentStatus, KnowledgeDocumentUpdate

    kb = _create_knowledge_base(test_db, test_user)
    document = _create_document(test_db, test_user, kb)
    document.source_type = "web"
    test_db.commit()
    original_name = document.name
    original_lock = KnowledgeService._lock_document_row

    def lock(db, doc_id):
        current = original_lock(db, doc_id)
        current.name = "uncommitted lock-holder change"
        return current

    lock_spy = MagicMock(side_effect=lock)
    permission = MagicMock(
        side_effect=(
            [None, ValueError("denied")] if reject_after_lock else ValueError("denied")
        )
    )
    monkeypatch.setattr(KnowledgeService, "_lock_document_row", lock_spy)
    monkeypatch.setattr(KnowledgeService, "_assert_can_manage_document", permission)
    with pytest.raises(ValueError, match="denied"):
        KnowledgeService.update_document(
            test_db,
            document.id,
            test_user.id,
            KnowledgeDocumentUpdate(status=DocumentStatus.DISABLED),
        )
    if reject_after_lock:
        assert lock_spy.call_count == 1
        assert not test_db.in_transaction()
        test_db.refresh(document)
        assert document.name == original_name
    else:
        lock_spy.assert_not_called()


@pytest.mark.parametrize("error", ["unavailable", "connection"])
def test_manual_refresh_maps_unavailable_lease_to_structured_failure(
    test_db, test_user, monkeypatch, error
):
    from redis.exceptions import ConnectionError

    from app.core.distributed_lock import DistributedLockUnavailableError
    from app.services.knowledge import web_refresh
    from app.services.knowledge.orchestrator import knowledge_orchestrator

    lease_error = (
        DistributedLockUnavailableError("lease unavailable")
        if error == "unavailable"
        else ConnectionError("disconnected")
    )
    monkeypatch.setattr(
        web_refresh.distributed_lock,
        "owned_watchdog_context",
        MagicMock(side_effect=lease_error),
    )
    result = asyncio.run(
        knowledge_orchestrator.refresh_web_document(test_db, test_user, 1)
    )
    assert result["success"] is False
    assert result["error_code"] == "REFRESH_FAILED"
