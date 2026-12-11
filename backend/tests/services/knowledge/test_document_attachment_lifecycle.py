# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Regression contracts for caller-authorized, independent document bodies."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, DocumentStatus, KnowledgeDocument
from app.models.subtask_context import ContextStatus, ContextType, SubtaskContext
from app.models.user import User
from app.schemas.knowledge import KnowledgeDocumentCreate, KnowledgeDocumentResponse
from app.services.context import context_service
from app.services.knowledge.document_read_service import DocumentReadService
from app.services.knowledge.external_document_access import get_document_access_or_raise
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.orchestrator import knowledge_orchestrator


@pytest.fixture
def bodies(monkeypatch: pytest.MonkeyPatch) -> tuple[MagicMock, dict[str, bytes]]:
    values = {}
    storage = MagicMock()
    storage.backend_type = "mysql"
    storage.get.side_effect = values.get
    storage.save.side_effect = lambda key, data, metadata: values.__setitem__(key, data)
    storage.delete.side_effect = lambda key: values.pop(key, None) is not None
    monkeypatch.setenv("ATTACHMENT_ENCRYPTION_ENABLED", "false")
    monkeypatch.setitem(
        context_service.get_attachment_binary_data.__globals__,
        "get_storage_backend",
        lambda db: storage,
    )
    return storage, values


@pytest.fixture
def kb(test_db: Session, test_user: User) -> Kind:
    record = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="attachment-lifecycle",
        namespace="default",
        json={"spec": {}},
        is_active=True,
    )
    test_db.add(record)
    test_db.commit()
    return record


def attachment(
    db: Session, user_id: int, bodies: tuple[MagicMock, dict[str, bytes]]
) -> SubtaskContext:
    record = SubtaskContext(
        user_id=user_id,
        subtask_id=0,
        context_type=ContextType.ATTACHMENT.value,
        name="source.md",
        status=ContextStatus.READY.value,
        extracted_text="original",
        text_length=8,
        type_data={
            "storage_key": "original",
            "storage_backend": "mysql",
            "original_filename": "source.md",
            "file_extension": "md",
            "file_size": 8,
            "mime_type": "text/markdown",
        },
    )
    db.add(record)
    db.commit()
    bodies[1]["original"] = b"original"
    return record


def create(
    db: Session,
    user: User,
    kb: Kind,
    source_id: int,
    entry: str = "rest",
    trigger_indexing: bool = False,
    **kwargs,
) -> KnowledgeDocumentResponse:
    if entry == "content":
        return knowledge_orchestrator.create_document_with_content(
            db,
            user,
            kb.id,
            name="copy",
            source_type="attachment",
            attachment_id=source_id,
            trigger_indexing=trigger_indexing,
            **kwargs,
        )
    return knowledge_orchestrator.create_document_from_attachment(
        db,
        user,
        kb.id,
        KnowledgeDocumentCreate(
            name="copy",
            attachment_id=source_id,
            file_extension="md",
            file_size=8,
            **kwargs,
        ),
        trigger_indexing=trigger_indexing,
    )


@pytest.mark.parametrize("entry", ["rest", "content"])
@pytest.mark.parametrize(
    "invalid", ["other_owner", "missing", "wrong_type", "not_ready"]
)
def test_invalid_source_is_rejected_before_reading_body(
    test_db,
    test_user,
    test_admin_user,
    kb,
    bodies,
    entry,
    invalid,
) -> None:
    source = attachment(test_db, test_user.id, bodies)
    if invalid == "other_owner":
        source.user_id = test_admin_user.id
    elif invalid == "wrong_type":
        source.context_type = "knowledge_base"
    elif invalid == "not_ready":
        source.status = ContextStatus.PARSING.value
    test_db.commit()
    source_id = 99999 if invalid == "missing" else source.id

    with pytest.raises(ValueError):
        create(test_db, test_user, kb, source_id, entry)

    bodies[0].get.assert_not_called()
    assert test_db.query(KnowledgeDocument).count() == 0


def test_create_discards_user_supplied_conversion_ref(
    test_db, test_user, test_admin_user, kb, bodies
) -> None:
    source = attachment(test_db, test_user.id, bodies)
    foreign = attachment(test_db, test_admin_user.id, bodies)
    config = {
        "converted_attachment_id": foreign.id,
        "_client_tag": "keep this",
        "_pending_external_refresh": {"staged_attachment_id": foreign.id},
        "_web_http_validators": {"etag": "untrusted"},
    }
    original_config = dict(config)

    created = create(test_db, test_user, kb, source.id, source_config=config)
    stored = test_db.get(KnowledgeDocument, created.id)

    assert stored.source_config == {"_client_tag": "keep this"}
    assert created.source_config["_client_tag"] == "keep this"
    assert config == original_config
    assert test_db.get(SubtaskContext, stored.attachment_id).user_id == test_user.id
    assert test_db.get(SubtaskContext, foreign.id).user_id == test_admin_user.id


@pytest.mark.parametrize("entry", ["rest", "content"])
def test_repeated_import_edit_and_delete_have_independent_bodies(
    test_db,
    test_user,
    kb,
    bodies,
    entry,
) -> None:
    source = attachment(test_db, test_user.id, bodies)
    first = create(test_db, test_user, kb, source.id, entry)
    second = create(test_db, test_user, kb, source.id, entry)

    assert len({source.id, first.attachment_id, second.attachment_id}) == 3
    first_body = context_service.get_context(test_db, first.attachment_id)
    second_body = context_service.get_context(test_db, second.attachment_id)
    assert (
        len({source.storage_key, first_body.storage_key, second_body.storage_key}) == 3
    )
    assert (
        context_service.get_attachment_binary_data(test_db, first_body) == b"original"
    )

    KnowledgeService.update_document_content(test_db, first.id, "edited", test_user.id)
    assert context_service.get_attachment_binary_data(test_db, first_body) == b"edited"
    assert context_service.get_attachment_binary_data(test_db, source) == b"original"
    assert (
        context_service.get_attachment_binary_data(test_db, second_body) == b"original"
    )

    assert KnowledgeService.delete_document(test_db, first.id, test_user.id).success
    assert context_service.get_context_optional(test_db, first.attachment_id) is None
    assert context_service.get_attachment_binary_data(test_db, source) == b"original"
    assert (
        context_service.get_attachment_binary_data(test_db, second_body) == b"original"
    )


@pytest.mark.parametrize("entry", ["rest", "content"])
def test_failed_create_cleans_unreferenced_copy(
    test_db, test_user, kb, bodies, entry
) -> None:
    source = attachment(test_db, test_user.id, bodies)

    with pytest.raises(ValueError):
        create(test_db, test_user, kb, source.id, entry, folder_id=99999)

    assert test_db.query(KnowledgeDocument).count() == 0
    assert test_db.query(SubtaskContext).count() == 1
    assert bodies[1] == {"original": b"original"}


@pytest.mark.parametrize("entry", ["rest", "content"])
def test_committed_document_keeps_copy_when_dispatch_fails(
    test_db,
    test_user,
    kb,
    bodies,
    entry,
    monkeypatch,
) -> None:
    from app.models.knowledge import DocumentIndexStatus
    from app.tasks.knowledge_tasks import index_document_task
    from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind

    source = attachment(test_db, test_user.id, bodies)
    test_db.add(retriever_kind(test_user.id, "retriever"))
    test_db.add(embedding_model_kind(test_user.id, "embedding"))
    kb.json = {
        "spec": {
            "retrievalConfig": {
                "retriever_name": "retriever",
                "embedding_config": {"model_name": "embedding"},
            }
        }
    }
    test_db.commit()
    enqueue = MagicMock(side_effect=RuntimeError("broker unavailable"))
    monkeypatch.setattr(index_document_task, "delay", enqueue)

    with pytest.raises(RuntimeError, match="broker unavailable"):
        create(test_db, test_user, kb, source.id, entry, trigger_indexing=True)

    document = test_db.query(KnowledgeDocument).one()
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.attachment_id != source.id
    copy = context_service.get_context(test_db, document.attachment_id)
    assert context_service.get_attachment_binary_data(test_db, copy) == b"original"
    assert context_service.get_attachment_binary_data(test_db, source) == b"original"
    assert test_db.query(SubtaskContext).count() == 2
    enqueue.assert_called_once()


@pytest.mark.parametrize("source_type", ["text", "file", "web"])
def test_dedicated_content_upload_creates_one_attachment(
    test_db,
    test_user,
    kb,
    bodies,
    source_type,
    monkeypatch,
) -> None:
    arguments = (
        {"content": "original"}
        if source_type == "text"
        else {
            "file_base64": "b3JpZ2luYWw=",
            "file_extension": "md",
        }
    )
    url = "https://example.com/page"
    if source_type == "web":
        monkeypatch.setattr(
            knowledge_orchestrator, "_scrape_url_content", lambda _: (b"original", "md")
        )
        arguments = {"url": url}

    document = knowledge_orchestrator.create_document_with_content(
        test_db,
        test_user,
        kb.id,
        "fresh",
        source_type,
        trigger_indexing=False,
        **arguments,
    )

    assert test_db.query(SubtaskContext).count() == 1
    if source_type == "web":
        assert document.source_config["url"] == url
    body = context_service.get_context(test_db, document.attachment_id)
    assert context_service.get_attachment_binary_data(test_db, body) == b"original"
    assert "source_attachment_id" not in body.type_data
    bodies[0].save.assert_called_once()


def test_multimodal_preflight_failure_cleans_copy(
    test_db,
    test_user,
    kb,
    bodies,
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.services.knowledge.model_ref_resolver import ModelRefResolutionError

    source = attachment(test_db, test_user.id, bodies)
    source.type_data = {
        **source.type_data,
        "file_extension": "png",
        "original_filename": "source.png",
    }
    test_db.commit()
    monkeypatch.setattr(settings, "KNOWLEDGE_MULTIMODAL_ENABLED", True)

    with pytest.raises(ModelRefResolutionError):
        create(test_db, test_user, kb, source.id, trigger_indexing=True)

    assert test_db.query(KnowledgeDocument).count() == 0
    assert test_db.query(SubtaskContext).count() == 1
    assert bodies[1] == {"original": b"original"}


@pytest.mark.parametrize("entry", ["rest", "content"])
def test_caller_kb_owner_and_document_attachment_owner_are_distinct(
    test_db,
    test_user,
    test_admin_user,
    kb,
    bodies,
    entry,
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember, ResourceRole

    kb.user_id = test_admin_user.id
    test_db.add(
        ResourceMember.create(
            resource_type="KnowledgeBase",
            resource_id=kb.id,
            entity_type="user",
            entity_id=str(test_user.id),
            role=ResourceRole.Developer.value,
            status=MemberStatus.APPROVED.value,
            invited_by_user_id=test_admin_user.id,
        )
    )
    test_db.commit()
    source = attachment(test_db, test_admin_user.id, bodies)
    assert KnowledgeService.can_manage_knowledge_base_documents(
        test_db, kb.id, test_user.id
    )

    with pytest.raises(ValueError):
        create(test_db, test_user, kb, source.id, entry)
    bodies[0].get.assert_not_called()

    source.user_id = test_user.id
    test_db.commit()
    first = create(test_db, test_user, kb, source.id, entry)
    second = create(test_db, test_user, kb, source.id, entry)
    first_body = context_service.get_context(test_db, first.attachment_id)
    second_body = context_service.get_context(test_db, second.attachment_id)
    assert first.user_id == first_body.user_id == test_user.id
    assert first_body.user_id != kb.user_id

    KnowledgeService.update_document_content(
        test_db, first.id, "manager edit", test_admin_user.id
    )
    assert context_service.get_attachment_binary_data(test_db, source) == b"original"
    assert (
        context_service.get_attachment_binary_data(test_db, second_body) == b"original"
    )
    assert KnowledgeService.delete_document(
        test_db, first.id, test_admin_user.id
    ).success
    assert context_service.get_context_optional(test_db, first.attachment_id) is None
    assert context_service.get_attachment_binary_data(test_db, source) == b"original"
    assert (
        context_service.get_attachment_binary_data(test_db, second_body) == b"original"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "existing",
    ["owned", "no_reference", "missing", "foreign", "wrong_type"],
)
async def test_manager_web_refresh_preserves_document_attachment_ownership(
    test_db, test_user, test_admin_user, kb, bodies, monkeypatch, existing
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember, ResourceRole

    test_admin_user.role = "user"
    test_db.add(
        ResourceMember.create(
            resource_type="KnowledgeBase",
            resource_id=kb.id,
            entity_type="user",
            entity_id=str(test_admin_user.id),
            role=ResourceRole.Maintainer.value,
            status=MemberStatus.APPROVED.value,
            invited_by_user_id=test_user.id,
        )
    )
    source = attachment(test_db, test_user.id, bodies)
    if existing == "foreign":
        source.user_id = test_admin_user.id
    elif existing == "wrong_type":
        source.context_type = ContextType.KNOWLEDGE_BASE.value
    document = KnowledgeDocument(
        user_id=test_user.id,
        kind_id=kb.id,
        attachment_id=(
            None
            if existing == "no_reference"
            else 99999 if existing == "missing" else source.id
        ),
        name="page.md",
        file_extension="md",
        source_type="web",
        source_config={"url": "https://example.com/page"},
        is_active=True,
    )
    test_db.add(document)
    test_db.commit()
    assert KnowledgeService.can_manage_knowledge_document(
        test_db, kb.id, test_admin_user.id, test_user.id
    )
    if existing in {"foreign", "wrong_type"}:
        assert not get_document_access_or_raise(
            test_db, user_id=test_admin_user.id, document_id=document.id
        ).content_readable
    scraped_content = "# Refreshed page\n\nNew body."
    scraper = SimpleNamespace(
        scrape_url=AsyncMock(
            return_value=SimpleNamespace(
                success=True,
                http_validators=None,
                content=scraped_content,
                url="https://example.com/page",
                title="Page",
                description=None,
                scraped_at=datetime.now(timezone.utc),
            )
        ),
        close=AsyncMock(),
    )
    monkeypatch.setattr(
        "app.services.knowledge.web_refresh.WebScraperService", lambda: scraper
    )

    @asynccontextmanager
    async def lease(_key):
        yield

    redis = MagicMock()
    redis.exists.return_value = False
    monkeypatch.setattr("app.services.knowledge.web_refresh._lease", lease)
    monkeypatch.setattr(
        "app.services.knowledge.web_refresh.distributed_lock._redis_client", redis
    )

    result = await knowledge_orchestrator.refresh_web_document(
        test_db, test_admin_user, document.id, trigger_indexing=False
    )

    assert result["success"], result
    test_db.expire_all()
    stored = test_db.get(KnowledgeDocument, document.id)
    body = test_db.get(SubtaskContext, stored.attachment_id)
    read = DocumentReadService().read_documents(
        test_db,
        document_ids=[stored.id],
        knowledge_base_ids=[kb.id],
        searchable_only=False,  # Refresh marks the document inactive until indexing.
    )[0]
    assert read["content"] == scraped_content
    assert stored.user_id == body.user_id == test_user.id
    assert body.subtask_id == 0
    assert body.context_type == ContextType.ATTACHMENT.value
    access = get_document_access_or_raise(
        test_db, user_id=test_admin_user.id, document_id=stored.id
    )
    assert access.content_readable
    assert access.downloadable
    assert access.attachment.id == body.id
    assert context_service.get_attachment_binary_data(test_db, body) == (
        scraped_content.encode("utf-8")
    )
    assert body.id != source.id
    assert source.extracted_text == "original"
    assert bodies[1]["original"] == b"original"
    scraper.close.assert_awaited_once()
    if existing == "foreign":
        assert source.user_id == test_admin_user.id
    elif existing == "wrong_type":
        assert source.context_type == ContextType.KNOWLEDGE_BASE.value


@pytest.mark.parametrize("phase", ["before_commit", "after_commit", "refresh"])
def test_database_failure_cleans_only_uncommitted_document_body(
    test_db,
    test_user,
    kb,
    bodies,
    monkeypatch,
    phase,
) -> None:
    source = attachment(test_db, test_user.id, bodies)
    commit = test_db.commit
    refresh = test_db.refresh

    def failing_commit():
        creating = any(
            isinstance(row, KnowledgeDocument) for row in test_db.identity_map.values()
        )
        if creating and phase == "before_commit":
            raise RuntimeError("database failure")
        commit()
        if creating and phase == "after_commit":
            raise RuntimeError("database failure")

    def failing_refresh(row, *args, **kwargs):
        if isinstance(row, KnowledgeDocument) and phase == "refresh":
            raise RuntimeError("database failure")
        return refresh(row, *args, **kwargs)

    monkeypatch.setattr(test_db, "commit", failing_commit)
    monkeypatch.setattr(test_db, "refresh", failing_refresh)
    with pytest.raises(RuntimeError, match="database failure"):
        create(test_db, test_user, kb, source.id)

    document = test_db.query(KnowledgeDocument).first()
    if phase == "before_commit":
        assert document is None
        assert test_db.query(SubtaskContext).count() == 1
        assert bodies[1] == {"original": b"original"}
    else:
        assert document is not None
        assert document.attachment_id != source.id
        copy = context_service.get_context(test_db, document.attachment_id)
        assert context_service.get_attachment_binary_data(test_db, copy) == b"original"
        assert test_db.query(SubtaskContext).count() == 2


@pytest.mark.parametrize("source_type", ["text", "file"])
def test_failed_dedicated_content_create_cleans_its_upload(
    test_db,
    test_user,
    kb,
    bodies,
    source_type,
) -> None:
    arguments = (
        {"content": "original"}
        if source_type == "text"
        else {
            "file_base64": "b3JpZ2luYWw=",
            "file_extension": "md",
        }
    )
    with pytest.raises(ValueError):
        knowledge_orchestrator.create_document_with_content(
            test_db,
            test_user,
            kb.id,
            "fresh",
            source_type,
            folder_id=99999,
            trigger_indexing=False,
            **arguments,
        )
    assert test_db.query(SubtaskContext).count() == 0
    assert not bodies[1]


@pytest.mark.parametrize("entry", ["rest", "content"])
def test_missing_source_binary_does_not_create_a_document_or_copy(
    test_db,
    test_user,
    kb,
    bodies,
    entry,
) -> None:
    from app.services.attachment.storage_backend import StorageError

    source = attachment(test_db, test_user.id, bodies)
    bodies[1].clear()
    with pytest.raises(StorageError):
        create(test_db, test_user, kb, source.id, entry)

    assert test_db.query(KnowledgeDocument).count() == 0
    assert test_db.query(SubtaskContext).count() == 1
    bodies[0].save.assert_not_called()


@pytest.mark.parametrize("entry", ["rest", "content"])
def test_deleting_original_source_preserves_imported_document_bodies(
    test_db,
    test_user,
    kb,
    bodies,
    entry,
) -> None:
    source = attachment(test_db, test_user.id, bodies)
    first = create(test_db, test_user, kb, source.id, entry)
    second = create(test_db, test_user, kb, source.id, entry)
    assert context_service.delete_context(test_db, source.id, test_user.id)

    for document in (first, second):
        body = context_service.get_context(test_db, document.attachment_id)
        assert context_service.get_attachment_binary_data(test_db, body) == b"original"


@pytest.mark.parametrize("entry", ["rest", "content"])
@pytest.mark.parametrize("operation", ["edit", "delete"])
def test_document_mutation_preserves_source_and_sibling_content(
    test_db,
    test_user,
    kb,
    bodies,
    entry,
    operation,
) -> None:
    source = attachment(test_db, test_user.id, bodies)
    first = create(test_db, test_user, kb, source.id, entry)
    second = create(test_db, test_user, kb, source.id, entry)
    sibling_body = context_service.get_context(test_db, second.attachment_id)

    if operation == "edit":
        KnowledgeService.update_document_content(
            test_db, first.id, "changed", test_user.id
        )
    else:
        assert KnowledgeService.delete_document(test_db, first.id, test_user.id).success

    assert context_service.get_attachment_binary_data(test_db, source) == b"original"
    assert (
        context_service.get_attachment_binary_data(test_db, sibling_body) == b"original"
    )


@pytest.mark.parametrize(
    "outcome",
    [
        "success",
        "disabled_before_success",
        "failed_before_replace",
        "failed_after_replace",
    ],
)
def test_web_refresh_publishes_staged_attachment_only_on_success(
    test_db, test_user, kb, bodies, outcome, monkeypatch
):
    from app.core.config import settings
    from app.services.knowledge.attachment_cleanup import WEB_ATTACHMENT_LIFECYCLE_OWNER
    from app.services.knowledge.external_refresh_snapshot import StagedWebRefresh
    from app.services.knowledge.index_state_machine import (
        mark_document_index_failed,
        mark_document_index_started,
        mark_document_index_succeeded,
        update_running_index,
    )
    from app.tasks.knowledge_tasks import index_document_task

    original = attachment(test_db, test_user.id, bodies)
    candidate, _ = context_service.upload_attachment(
        test_db,
        user_id=test_user.id,
        filename="page.md",
        binary_data=b"updated",
        lifecycle_owner=WEB_ATTACHMENT_LIFECYCLE_OWNER,
    )
    document = KnowledgeDocument(
        kind_id=kb.id,
        user_id=test_user.id,
        name="page.md",
        file_extension="md",
        file_size=8,
        attachment_id=original.id,
        source_type="web",
        is_active=True,
        status=DocumentStatus.ENABLED,
        index_status=DocumentIndexStatus.SUCCESS,
        source_config={"url": "https://example.com"},
    )
    test_db.add(document)
    test_db.commit()

    kb.json = {
        "spec": {
            "retrievalConfig": {
                "retriever_name": "rag",
                "embedding_config": {"model_name": "embedding"},
            }
        }
    }
    test_db.commit()
    dispatch = MagicMock(return_value=SimpleNamespace(id="web-index"))
    monkeypatch.setattr(index_document_task, "delay", dispatch)
    monkeypatch.setattr(settings, "KNOWLEDGE_CONVERSION_ENABLED", True)
    monkeypatch.setattr(settings, "KNOWLEDGE_CONVERSION_FILE_TYPES", "md")
    assert settings.needs_conversion("md")
    published = MagicMock()
    monkeypatch.setattr(
        "app.services.knowledge.index_state_machine.emit_manual_web_refresh", published
    )
    result = knowledge_orchestrator._schedule_indexing_celery(
        test_db,
        kb,
        document,
        test_user,
        expected_generation=0,
        staged_web_refresh=StagedWebRefresh(
            candidate.id, 7, {"title": "Updated"}, manual=True
        ),
    )
    assert result["scheduled"]
    generation = result["index_generation"]
    assert dispatch.call_args.kwargs["attachment_id"] == candidate.id
    assert document.attachment_id == original.id
    public_config = KnowledgeDocumentResponse.model_validate(document).source_config
    assert "_pending_external_refresh" not in public_config
    assert mark_document_index_started(test_db, document.id, generation).should_execute

    published.assert_not_called()
    if outcome in {"success", "disabled_before_success"}:
        if outcome == "disabled_before_success":
            document.status = DocumentStatus.DISABLED
            test_db.commit()
        assert mark_document_index_succeeded(test_db, document.id, generation)
        assert document.attachment_id == candidate.id
        published.assert_called_once_with(kb.id, document.id, 7, reindexed=True)
        assert document.status == (
            DocumentStatus.DISABLED
            if outcome == "disabled_before_success"
            else DocumentStatus.ENABLED
        )
        assert (
            "lifecycle_owner" not in test_db.get(SubtaskContext, candidate.id).type_data
        )
        assert document.file_size == 7
        assert document.source_config["title"] == "Updated"
        assert test_db.get(SubtaskContext, original.id).type_data[
            "lifecycle_owner"
        ] == (WEB_ATTACHMENT_LIFECYCLE_OWNER)
    else:
        if outcome == "failed_after_replace":
            assert (
                update_running_index(test_db, document.id, generation, "replace")
                == "active"
            )
        assert mark_document_index_failed(test_db, document.id, generation)
        assert document.attachment_id == original.id
        published.assert_not_called()
        assert document.source_config["web_auto_update"]["last_error"]
        assert document.source_config["web_auto_update"]["consecutive_failures"] == 1
        assert document.index_status == (
            DocumentIndexStatus.SUCCESS
            if outcome == "failed_before_replace"
            else DocumentIndexStatus.FAILED
        )
    assert "_pending_external_refresh" not in document.source_config
