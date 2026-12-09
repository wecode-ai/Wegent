# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, DocumentStatus, KnowledgeDocument
from app.schemas.knowledge import KnowledgeBaseResponse, KnowledgeBaseUpdate
from app.services.knowledge.index_state_machine import (
    mark_document_index_failed,
    mark_document_index_started,
    update_running_index,
)
from app.services.knowledge.knowledge_service import KnowledgeService
from app.tasks import web_auto_update_tasks as tasks


@pytest.fixture
def web_document(test_db, test_user):
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="web-refresh",
        namespace="default",
        json={"spec": {"name": "Web refresh", "webAutoUpdateEnabled": True}},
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
    monkeypatch.setattr(tasks, "_stage_and_enqueue", stage)

    assert tasks.refresh_web_document_task.run(web_document.id, 1) == expected
    test_db.refresh(web_document)
    stage.assert_not_called()
    assert web_document.attachment_id == 111
    assert web_document.index_generation == 1
    assert web_document.index_status == DocumentIndexStatus.SUCCESS
    assert web_document.is_active
    check = web_document.source_config[tasks.CHECK_KEY]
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
        tasks._stage_and_enqueue(test_db, web_document, kb, test_user, b"new body")
        == "scheduled"
    )
    assert web_document.attachment_id == 222
    assert enqueue.call_args.kwargs["prepared_index"].generation == 2
    assert web_document.is_active
    assert mark_document_index_started(test_db, web_document.id, 2).should_execute
    if replacement_started:
        assert update_running_index(test_db, web_document.id, 2, "replace") == "active"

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
