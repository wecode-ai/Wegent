# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

import json
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy.orm import Session

from app.ipc import tasks
from app.ipc.client import _body
from app.services.auth.task_token import is_project_group_task
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.task_knowledge_base_service import TaskKnowledgeBaseService


@pytest.fixture
def remote(monkeypatch):
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/test.sock")
    post = Mock()
    monkeypatch.setattr(tasks, "post", post)
    return post


def test_task_scoped_owner_requires_matching_default(remote):
    db = Session()
    db.query = Mock()
    db.query.return_value.filter.return_value.first.return_value = SimpleNamespace(
        user_id=17
    )
    remote.return_value = b'{"ids":[8]}'
    assert tasks.read_user(db, 10, 2, 7) is None
    db.query.assert_not_called()
    assert tasks.read_user(db, 10, 2, 8) == 17
    remote.assert_called_with(
        "/private/test.sock",
        "/uds/tasks/default-knowledge",
        {"task_id": 10, "user_id": 2, "knowledge_base_id": 8},
    )


def test_legacy_scope_checks_owner(remote):
    remote.return_value = b'{"document":{"metadata":{"labels":{"source":"project_automation","dispatchRole":"executor"}}}}'
    token = SimpleNamespace(project_group_execution=None, task_id=91, user_id=6)
    assert is_project_group_task(Session(), token)
    remote.assert_called_once_with(
        "/private/test.sock",
        "/uds/tasks/snapshot",
        {"scope": "owned", "task_id": 91, "user_id": 6},
    )


def test_bound_refs(remote):
    db = Session()
    service = TaskKnowledgeBaseService()
    service.get_task = Mock()
    remote.return_value = b'{"document":{"spec":{"knowledgeBaseRefs":[{"id":32}]}}}'
    assert service._binding_task(db, 7).json["spec"]["knowledgeBaseRefs"] == [
        {"id": 32}
    ]
    service.get_task.assert_not_called()
    remote.return_value = (
        b'{"document":{"spec":{"knowledgeBaseRefs":[{"name":"legacy"}]}}}'
    )
    task = service._binding_task(db, 7)
    service.get_task.assert_not_called()
    remote.return_value = b'{"updated":true}'
    service._batch_migrate_kb_refs(db, task, [(0, 17)])
    remote.assert_called_with(
        "/private/test.sock",
        "/uds/tasks/backfill-knowledge-ids",
        {"task_id": 7, "refs": [{"name": "legacy"}], "resolved": [(0, 17)]},
    )


def test_missing_parent_and_transport_error(remote):
    db = Session()
    remote.return_value = b'{"task_id":null}'
    assert KnowledgeService.resolve_task_id_for_user_subtask(db, 7) is None
    remote.side_effect = httpx.ConnectError("unreachable")
    with pytest.raises(httpx.ConnectError):
        tasks.is_member(1, 2)


def test_private_slow_log_prefix():
    value = {"key": "secret", "text": "知识库"}
    body = _body(value)
    assert not body[:512].strip()
    assert json.loads(body) == value
