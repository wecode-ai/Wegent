# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for knowledge indexing state machine helpers."""

from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest
from sqlalchemy import create_engine, update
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
from app.services.knowledge.external_refresh_snapshot import (
    stage_external_refresh_attachment,
)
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


def _start_refreshed_index(test_db: Session, document: KnowledgeDocument) -> int:
    prepared = prepare_external_refresh_enqueue(test_db, document.id)
    assert prepared.should_enqueue and prepared.generation is not None
    attempt = begin_external_import_attempt(
        test_db,
        document.id,
        prepared.generation,
    )
    assert attempt.should_execute and attempt.generation is not None
    test_db.refresh(document)
    source_config = dict(document.source_config)
    external = dict(source_config["external"])
    sync = dict(external["sync"])
    sync["content_version"] = "v2"
    external["sync"] = sync
    source_config["external"] = external
    assert stage_external_refresh_attachment(
        source_config, generation=attempt.generation, attachment_id=222
    )
    document.source_config = source_config
    document.attachment_id = 222
    document.file_size = 200
    test_db.commit()

    queued = prepare_document_index_enqueue(
        test_db,
        document.id,
        replace_active=True,
        expected_generation=attempt.generation,
    )
    assert queued.should_enqueue
    assert queued.generation == attempt.generation + 1
    test_db.refresh(document)
    snapshot = document.source_config["_pending_external_refresh"]
    assert snapshot["generation"] == document.index_generation == queued.generation
    assert snapshot["staged_attachment_id"] == 222
    assert mark_document_index_started(
        test_db, document.id, queued.generation
    ).should_execute
    return queued.generation


@pytest.mark.integration
def test_stale_import_cannot_replace_or_finalize_refreshed_index(
    test_db: Session, test_user: User
) -> None:
    document = _create_synced_refresh_document(
        test_db, test_user, index_status=DocumentIndexStatus.SUCCESS
    )
    generation = _start_refreshed_index(test_db, document)
    snapshot = dict(document.source_config["_pending_external_refresh"])
    stale = generation - 1

    decision = prepare_document_index_enqueue(
        test_db, document.id, replace_active=True, expected_generation=stale
    )

    assert decision.should_enqueue is False
    assert decision.reason == "stale_generation"
    assert not mark_document_index_succeeded(test_db, document.id, stale)
    assert not mark_document_index_failed(test_db, document.id, stale)
    test_db.refresh(document)
    assert document.index_generation == generation
    assert document.index_status == DocumentIndexStatus.INDEXING
    assert document.attachment_id == 222
    assert document.source_config["_pending_external_refresh"] == snapshot


@pytest.mark.integration
def test_unrelated_reindex_does_not_claim_refresh_snapshot(
    test_db: Session, test_user: User
) -> None:
    document = _create_synced_refresh_document(
        test_db, test_user, index_status=DocumentIndexStatus.SUCCESS
    )
    generation = _start_refreshed_index(test_db, document)

    queued = prepare_document_index_enqueue(test_db, document.id, replace_active=True)

    assert queued.should_enqueue
    assert queued.generation == generation + 1
    test_db.refresh(document)
    assert (
        document.source_config["_pending_external_refresh"]["generation"] == generation
    )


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

    generation = _start_refreshed_index(test_db, document)
    finalized = mark_document_index_failed(
        test_db,
        document.id,
        generation,
        error=build_processing_error(
            stage=DocumentProcessingStage.INDEXING,
            code="indexing_failed",
            message="New body indexing failed",
            retryable=True,
            generation=generation,
        ),
    )

    test_db.refresh(document)
    assert finalized is True
    assert document.attachment_id == 111
    assert document.file_size == 1024
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.processing_error_payload["code"] == "previous_index_failure"
    assert document.external_source_config["sync"]["content_version"] == "v1"
    assert document.external_source_config["sync"]["indexed_version"] == "v1"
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

    generation = _start_refreshed_index(test_db, document)
    finalized = mark_document_index_succeeded(
        test_db,
        document.id,
        generation,
    )

    test_db.refresh(document)
    assert finalized is True
    assert document.attachment_id == 222
    assert document.file_size == 200
    assert document.external_source_config["sync"]["content_version"] == "v2"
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
    generation = _start_refreshed_index(test_db, document)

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


@pytest.mark.parametrize("redis_state", ["live", "missing", "unavailable"])
def test_scanner_uses_index_lease_even_when_business_timestamp_changes(
    test_db,
    test_user,
    monkeypatch,
    redis_state,
):
    from contextlib import nullcontext

    from redis.exceptions import RedisError

    from app.tasks.knowledge_tasks import scan_stale_index_tasks

    kb = _create_knowledge_base(test_db, test_user)
    doc = _create_document(
        test_db,
        test_user,
        kb,
        index_status=DocumentIndexStatus.INDEXING,
        index_generation=3,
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

    assert scan_stale_index_tasks.run()["marked_count"] == int(redis_state == "missing")
    test_db.refresh(doc)
    assert doc.index_status == (
        DocumentIndexStatus.FAILED
        if redis_state == "missing"
        else DocumentIndexStatus.INDEXING
    )
    client.mget.assert_called_once_with([f"wegent:knowledge:index-lease:{doc.id}:3"])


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
