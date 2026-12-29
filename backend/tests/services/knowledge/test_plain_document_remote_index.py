# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Focused tests for the plain-document remote index closure.

The document create/rebuild entry must reach knowledge_runtime with the
retrieval resources Backend authorized for the knowledge base owner. Any local
index call fails the test, remote failures stay visible, and a stale indexing
generation never overwrites a newer result.
"""

from __future__ import annotations

from contextlib import contextmanager, nullcontext
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.models.subtask_context import SubtaskContext
from app.models.user import User
from app.schemas.knowledge import KnowledgeDocumentCreate
from app.services.context import context_service
from app.services.knowledge import search_execution
from app.services.knowledge.indexing import run_document_indexing
from app.services.knowledge.orchestrator import knowledge_orchestrator
from app.services.rag import direct_injection
from app.services.rag.remote_gateway import RemoteRagGateway, RemoteRagGatewayError
from app.tasks.knowledge_tasks import index_document_task
from shared.models import PresignedUrlContentRef, RemoteIndexRequest, RetrievalScope
from tests.utils.remote_only import reject_local_rag_imports  # noqa: F401
from tests.utils.retrieval_resources import embedding_model_kind
from tests.utils.retrieval_resources import retriever_kind as build_retriever_kind


@contextmanager
def _lock_context(acquired: bool):
    yield acquired


@contextmanager
def _task_request_context(*, retries: int = 0):
    index_document_task.push_request(id="task-1", retries=retries, hostname="worker")
    try:
        yield
    finally:
        index_document_task.pop_request()


def _response(url: str, *, status_code: int, json_body: dict) -> httpx.Response:
    return httpx.Response(
        status_code, json=json_body, request=httpx.Request("POST", url)
    )


def _create_knowledge_base(db: Session, user: User) -> Kind:
    kb = Kind(
        user_id=user.id,
        kind="KnowledgeBase",
        name="plain-doc-remote-kb",
        namespace="default",
        json={
            "spec": {
                "name": "plain-doc-remote-kb",
                "retrievalConfig": {
                    "retriever_name": "retriever-a",
                    "retriever_namespace": "default",
                    "embedding_config": {
                        "model_name": "embedding-a",
                        "model_namespace": "default",
                    },
                },
            }
        },
        is_active=True,
    )
    db.add(kb)
    db.commit()
    db.refresh(kb)
    return kb


def _create_document(
    db: Session,
    user: User,
    kb: Kind,
    *,
    index_status: DocumentIndexStatus = DocumentIndexStatus.NOT_INDEXED,
    index_generation: int = 0,
) -> KnowledgeDocument:
    document = KnowledgeDocument(
        kind_id=kb.id,
        attachment_id=23,
        name="release-notes",
        file_extension="md",
        file_size=128,
        status="enabled",
        user_id=user.id,
        is_active=True,
        source_type="file",
        index_status=index_status,
        index_generation=index_generation,
    )
    db.add(document)
    db.commit()
    db.refresh(document)
    return document


def _prepare_indexable_kb(db: Session, user: User) -> tuple[Kind, KnowledgeDocument]:
    db.add(build_retriever_kind(user.id, "retriever-a"))
    db.add(embedding_model_kind(user.id, "embedding-a"))
    db.commit()
    kb = _create_knowledge_base(db, user)
    document = _create_document(db, user, kb)
    return kb, document


def _index_kwargs(kb: Kind, document: KnowledgeDocument, user: User) -> dict[str, Any]:
    return {
        "knowledge_base_id": str(kb.id),
        "attachment_id": document.attachment_id,
        "retriever_name": "retriever-a",
        "retriever_namespace": "default",
        "embedding_model_name": "embedding-a",
        "embedding_model_namespace": "default",
        "user_id": user.id,
        "user_name": user.user_name,
        "document_id": document.id,
        "trigger_summary": False,
    }


def _patch_remote_request(mocker: Any, *, index_status_code: int = 202) -> MagicMock:
    """Patch the runtime POST and return the recorded mock."""
    delete_path = "/internal/rag/delete-document-index"
    index_path = "/internal/rag/index"

    def _post(*args: Any, **kwargs: Any) -> httpx.Response:
        url = args[0]
        if url.endswith(delete_path):
            return _response(url, status_code=200, json_body={"deleted_chunks": 0})
        assert url.endswith(index_path)
        assert kwargs["json"]["knowledge_base_id"]
        if index_status_code >= 400:
            return _response(
                url,
                status_code=index_status_code,
                json_body={
                    "code": "runtime_unavailable",
                    "message": "knowledge runtime unavailable",
                    "retryable": True,
                },
            )
        return _response(url, status_code=202, json_body={"status": "accepted"})

    return mocker.patch("httpx.AsyncClient.post", side_effect=_post)


def test_document_index_request_reaches_runtime_with_authorized_resources(
    test_db: Session, test_user: User, mocker
) -> None:
    kb, document = _prepare_indexable_kb(test_db, test_user)
    mocker.patch(
        "app.services.rag.remote_gateway.SessionLocal", return_value=MagicMock()
    )
    mocker.patch(
        "app.services.rag.remote_gateway.build_content_ref_for_attachment",
        return_value=PresignedUrlContentRef(
            kind="presigned_url",
            url="https://storage.example.com/release-notes.md",
        ),
    )
    mocker.patch(
        "app.services.rag.remote_gateway._get_attachment_source_metadata",
        return_value=("release-notes.md", ".md"),
    )
    post = _patch_remote_request(mocker)

    result = run_document_indexing(**_index_kwargs(kb, document, test_user), db=test_db)

    assert result["status"] == "accepted"
    index_calls = [
        call
        for call in post.await_args_list
        if call.args[0].endswith("/internal/rag/index")
    ]
    assert len(index_calls) == 1
    assert len(post.await_args_list) == 1
    body = index_calls[0].kwargs["json"]
    assert body["knowledge_base_id"] == kb.id
    assert body["document_id"] == document.id
    assert body["attempt"]["generation"] == 0
    assert body["authorized_resources"] == {
        "knowledge_base_id": kb.id,
        "index_owner_user_id": test_user.id,
        "operation": "index",
        "retriever": {
            "kind": "Retriever",
            "name": "retriever-a",
            "namespace": "default",
        },
        "embedding_model": {
            "kind": "Model",
            "name": "embedding-a",
            "namespace": "default",
        },
        "explicit_selection": False,
    }


def test_remote_index_failure_is_visible_without_local_index(
    test_db: Session, test_user: User, mocker
) -> None:
    kb, document = _prepare_indexable_kb(test_db, test_user)
    mocker.patch(
        "app.services.rag.remote_gateway.SessionLocal", return_value=MagicMock()
    )
    mocker.patch(
        "app.services.rag.remote_gateway.build_content_ref_for_attachment",
        return_value=PresignedUrlContentRef(
            kind="presigned_url",
            url="https://storage.example.com/release-notes.md",
        ),
    )
    mocker.patch(
        "app.services.rag.remote_gateway._get_attachment_source_metadata",
        return_value=("release-notes.md", ".md"),
    )
    _patch_remote_request(mocker, index_status_code=503)

    with pytest.raises(RemoteRagGatewayError):
        run_document_indexing(**_index_kwargs(kb, document, test_user), db=test_db)


def test_stale_generation_task_never_reaches_the_index_gateway(
    test_db: Session, test_user: User, mocker, monkeypatch
) -> None:
    """An older generation cannot overwrite the newer indexing result."""
    kb, document = _prepare_indexable_kb(test_db, test_user)
    document.index_status = DocumentIndexStatus.SUCCESS
    document.index_generation = 2
    test_db.commit()

    gateway = MagicMock()
    gateway.index_document = AsyncMock(
        side_effect=AssertionError("stale generation must not write")
    )
    get_gateway = mocker.patch(
        "app.services.knowledge.indexing.get_rag_gateway", return_value=gateway
    )
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
        lambda *args, **kwargs: _lock_context(True),
    )
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal",
        lambda: nullcontext(test_db),
    )

    with _task_request_context():
        result = index_document_task.run(
            **(_index_kwargs(kb, document, test_user) | {"index_generation": 1})
        )

    assert result["status"] == "skipped"
    assert result["reason"] == "stale_generation"
    get_gateway.assert_not_called()
    gateway.index_document.assert_not_called()
    test_db.refresh(document)
    assert document.index_generation == 2
    assert document.index_status == DocumentIndexStatus.SUCCESS


@pytest.mark.usefixtures("lease_store")
@pytest.mark.parametrize(
    "revocation",
    ["access", "operation", "caller_inactive", "owner_model", "owner_retriever"],
)
def test_queued_manual_index_rejects_changed_caller_permission(
    test_db: Session, test_user: User, mocker, monkeypatch, revocation: str
) -> None:
    from app.models.resource_member import ResourceMember

    kb, document = _prepare_indexable_kb(test_db, test_user)
    caller = User(user_name="queued-caller", password_hash="unused", is_active=True)
    test_db.add(caller)
    test_db.flush()
    grant = ResourceMember.create(
        resource_type="KnowledgeBase",
        resource_id=kb.id,
        entity_type="user",
        entity_id=str(caller.id),
        role="Developer",
        status="approved",
    )
    test_db.add(grant)
    test_db.commit()
    dispatched = []
    mocker.patch(
        "app.tasks.knowledge_tasks.index_document_task.delay",
        side_effect=lambda **kwargs: dispatched.append(kwargs)
        or MagicMock(id="queued"),
    )
    knowledge_orchestrator.reindex_document(
        db=test_db, user=caller, document_id=document.id, trigger_summary=False
    )
    if revocation == "access":
        grant.status = "rejected"
    elif revocation == "operation":
        grant.role = "Reporter"
    elif revocation == "caller_inactive":
        caller.is_active = False
    else:
        kind_name = "embedding-a" if revocation == "owner_model" else "retriever-a"
        resource = test_db.query(Kind).filter(Kind.name == kind_name).one()
        resource.is_active = False
    test_db.commit()
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.SessionLocal", lambda: nullcontext(test_db)
    )
    monkeypatch.setattr("app.services.knowledge.indexing.SessionLocal", lambda: test_db)
    monkeypatch.setattr(
        "app.tasks.knowledge_tasks.distributed_lock.acquire_watchdog_context",
        lambda *args, **kwargs: _lock_context(True),
    )
    mocker.patch(
        "httpx.AsyncClient.post",
        side_effect=AssertionError("denied task reached runtime"),
    )

    from fastapi import HTTPException

    with _task_request_context(), pytest.raises(HTTPException) as error:
        index_document_task.run(**dispatched[0])
    assert error.value.status_code == 403
    document = test_db.get(KnowledgeDocument, dispatched[0]["document_id"])
    assert document.index_status == DocumentIndexStatus.FAILED
    assert document.processing_error_payload is not None


def test_index_rejects_record_with_another_logical_resource_name(
    test_db: Session, test_user: User, mocker
) -> None:
    from fastapi import HTTPException

    kb, document = _prepare_indexable_kb(test_db, test_user)
    retriever = test_db.query(Kind).filter(Kind.name == "retriever-a").one()
    retriever.json = {
        **retriever.json,
        "metadata": {"name": "different-resource", "namespace": "default"},
    }
    test_db.commit()
    mocker.patch(
        "httpx.AsyncClient.post",
        side_effect=AssertionError("invalid identity executed"),
    )
    with pytest.raises(HTTPException) as error:
        run_document_indexing(**_index_kwargs(kb, document, test_user), db=test_db)
    assert error.value.status_code == 403
