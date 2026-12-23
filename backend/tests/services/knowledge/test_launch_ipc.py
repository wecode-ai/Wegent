# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.ipc import launch
from app.schemas.task import TaskCreate


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/test.sock")
    with Session() as session:
        yield session


def test_reservation_never_retries_ambiguous_delivery(db, monkeypatch):
    post = Mock(
        side_effect=[
            httpx.ConnectError("offline"),
            httpx.ReadTimeout("unknown"),
            b'{"task_id":12}',
        ]
    )
    monkeypatch.setattr(launch, "post", post)
    with pytest.raises(HTTPException) as offline:
        launch.reserve(db, 9)
    assert offline.value.status_code == 503
    with pytest.raises(HTTPException) as error:
        launch.reserve(db, 9)
    assert error.value.status_code == 502
    assert launch.reserve(db, 9) == 12
    assert post.call_count == 3
    post.assert_called_with(
        "/private/test.sock", "/uds/tasks/reserve", {"user_id": 9}, timeout=5
    )


async def test_cancel_preserves_owner_and_denial(db, monkeypatch):
    response = httpx.Response(403, json={"detail": "forbidden"})
    post = Mock(
        side_effect=[
            b'{"task_id":12}',
            httpx.HTTPStatusError(
                "denied",
                request=httpx.Request("POST", "http://localhost"),
                response=response,
            ),
        ]
    )
    monkeypatch.setattr(launch, "post", post)
    await launch.cancel(db, 9, 12)
    with pytest.raises(HTTPException) as error:
        await launch.cancel(db, 9, 12)
    assert error.value.status_code == 403
    post.assert_called_with(
        "/private/test.sock",
        "/uds/tasks/cancel",
        {"user_id": 9, "task_id": 12},
        timeout=5,
    )


def test_batch_reads_and_local_transaction(db, monkeypatch):
    post = Mock(
        side_effect=[
            b'{"12":"COMPLETED"}',
            b'[{"id":13,"updated_at":"2026-02-01T10:00:00","result":{"value":"done"},"error_message":null,"status":"COMPLETED"}]',
        ]
    )
    monkeypatch.setattr(launch, "post", post)
    with db.begin_nested():
        with pytest.raises(RuntimeError, match="clean transaction"):
            launch.reserve(db, 9)
        with pytest.raises(RuntimeError, match="clean transaction"):
            launch.start_subscription(db, 10)
        post.assert_not_called()
    assert launch.states(db, [12]) == {12: "COMPLETED"}
    assert launch.assistants(db, [13])[0].result == {"value": "done"}


async def test_execution_preparation_requires_matching_turn(db, monkeypatch):
    turn = launch.CreatedSession(
        task_id=12,
        assistant_subtask_id=13,
        user_subtask_id=10,
        task_json={},
        message_id=2,
        bot_ids=[8],
        executor_name="",
        executor_namespace="",
    )
    body = dict(
        user_subtask_id=10,
        subtask_id=13,
        task_id=12,
        team_id=4,
        user_id=9,
        model_config={"model": "m"},
        bot=[{"id": 8}],
        prompt="hello",
    )
    post = AsyncMock(
        side_effect=[json.dumps(body), json.dumps({**body, "user_subtask_id": 99})]
    )
    monkeypatch.setattr(launch, "post_async", post)
    assert (await launch.execution_request(turn, 4, 9, "hello")).prompt == "hello"
    with pytest.raises(ValueError):
        await launch.execution_request(turn, 4, 9, "hello")


def test_subscription_start_commits_only_after_transition(db, monkeypatch):
    post = Mock(side_effect=[b'{"changed":false}', b'{"changed":true}'])
    monkeypatch.setattr(launch, "post", post)
    commit = Mock()
    monkeypatch.setattr(db, "commit", commit)
    assert not launch.start_subscription(db, 5)
    commit.assert_not_called()
    assert launch.start_subscription(db, 5)
    commit.assert_called_once_with()


async def test_named_session_verifies_labels_after_commit(db, monkeypatch):

    team = SimpleNamespace(id=4, name="writer", namespace="default")
    user = SimpleNamespace(id=9, user_name="owner")
    params = SimpleNamespace(
        task_name="knowledge-artifact-a-1",
        title="title",
        message="summarize",
        source="knowledge_artifact",
        client_origin="frontend",
        knowledge_base_id=31,
    )
    params.artifact_id = "a"
    params.attempt = 1
    params.document_ids = [7, 8]
    labels = {"source": "knowledge_artifact", "artifactId": "a", "artifactAttempt": "1"}
    result = dict(
        task_id=12,
        user_subtask_id=10,
        assistant_subtask_id=13,
        task_json={"metadata": {"name": params.task_name, "labels": labels}},
        message_id=2,
        bot_ids=[8],
        executor_name="",
        executor_namespace="",
    )
    post = AsyncMock(side_effect=[json.dumps(result), json.dumps(result)])
    monkeypatch.setattr(launch, "post_async", post)
    commit = Mock()
    monkeypatch.setattr(db, "commit", commit)
    session = await launch.knowledge_session(db, user, team, params)
    commit.assert_called_once_with()
    assert session.task_id == 12 and session.assistant_subtask_id == 13
    assert post.call_args.args[2]["document_ids"] == [7, 8]
    params.attempt = 2
    with pytest.raises(RuntimeError):
        await launch.knowledge_session(db, user, team, params)


def test_repair_absent_or_committed_turn(db, monkeypatch):
    post = Mock(side_effect=[b"null", b'{"task_id":12,"assistant_subtask_id":13}'])
    monkeypatch.setattr(launch, "post", post)
    assert launch.repair(9, "named") is None
    assert launch.repair(9, "named").assistant_subtask_id == 13


def test_missing_override_still_uses_private_socket(db, monkeypatch):
    monkeypatch.delenv("WEGENT_IPC_SOCKET")
    post = Mock(side_effect=httpx.ConnectError("offline"))
    monkeypatch.setattr(launch, "post", post)
    with pytest.raises(httpx.ConnectError):
        launch.states(db, [12])
    post.assert_called_once_with(
        launch.socket_path(), "/uds/tasks/states", {"ids": [12]}
    )


async def test_dispatch_sends_enriched_turn_and_awaits_admission(db, monkeypatch):
    from shared.models.execution import ExecutionRequest
    from shared.models.knowledge import KnowledgeBaseScope

    request = ExecutionRequest(
        task_id=31,
        subtask_id=41,
        user_subtask_id=40,
        user_id=7,
        team_id=4,
        prompt="selected document content",
        system_prompt="trusted instructions",
        knowledge_base_scopes=[
            KnowledgeBaseScope(
                knowledge_base_id=12, scope_restricted=True, document_ids=[101, 102]
            )
        ],
    )
    post = AsyncMock(
        side_effect=[b'{"task_id":31}', b'{"task_id":32}', httpx.ReadTimeout("unknown")]
    )
    monkeypatch.setattr(launch, "post_async", post)
    await launch.dispatch(request)
    path, route, payload = post.await_args.args
    assert path == "/private/test.sock" and route == "/uds/tasks/dispatch"
    assert payload["prompt"] == request.prompt
    assert payload["system_prompt"] == request.system_prompt
    assert payload["knowledge_base_scopes"] == [
        {"knowledge_base_id": 12, "scope_restricted": True, "document_ids": [101, 102]}
    ]
    with pytest.raises(RuntimeError, match="Dispatch response"):
        await launch.dispatch(request)
    with pytest.raises(httpx.ReadTimeout):
        await launch.dispatch(request)
    assert post.await_count == 3


async def test_preflight_forbidden_stops_before_creation(db, monkeypatch):
    response = httpx.Response(403, json={"detail": "Artifact agent unavailable"})
    post = AsyncMock(
        side_effect=httpx.HTTPStatusError(
            "denied",
            request=httpx.Request("POST", "http://localhost"),
            response=response,
        )
    )
    monkeypatch.setattr(launch, "post_async", post)
    with pytest.raises(ValueError, match="Artifact agent unavailable"):
        await launch.knowledge_preflight(9, "team", "default")
    post.assert_awaited_once()


@pytest.mark.parametrize("namespace,model", [("system", "model-a"), ("default", None)])
def test_reserved_session_preserves_repository_visibility_and_model(
    db, monkeypatch, namespace, model
):
    post = Mock(
        side_effect=[b'{"task_id":12}', b'{"task_id":14}', httpx.ReadTimeout("unknown")]
    )
    monkeypatch.setattr(launch, "post", post)
    task = TaskCreate(
        team_id=4,
        title="Code wiki: example",
        prompt="Generate",
        git_url="https://example.org/a/b",
        git_repo="a/b",
        git_domain="example.org",
        source="code_wiki",
        task_type="code",
        model_id=model,
        force_override_bot_model_type="public" if model else None,
    )

    def send():
        launch.launch_reserved(
            db=db, obj_in=task, user_id=9, task_id=12, namespace=namespace
        )

    with db.begin_nested():
        with pytest.raises(RuntimeError, match="clean transaction"):
            send()
        post.assert_not_called()
    send()
    path, endpoint, body = post.call_args.args
    assert path == "/private/test.sock"
    assert endpoint == "/uds/tasks/reserved-session"
    assert post.call_args.kwargs == {"timeout": 30}
    assert body == {
        "user_id": 9,
        "task_id": 12,
        "team_id": 4,
        "namespace": namespace,
        "title": task.title,
        "prompt": task.prompt,
        "git_url": task.git_url,
        "git_repo": "a/b",
        "git_domain": "example.org",
        "git_repo_id": 0,
        "branch_name": "",
        "source": "code_wiki",
        "auto_delete_executor": "false",
        "client_origin": "frontend",
        "model_id": model,
        "force_override_bot_model": bool(model),
        "force_override_bot_model_type": "public" if model else None,
    }
    for _ in range(2):
        with pytest.raises(HTTPException) as failure:
            send()
        assert failure.value.status_code == 502
    assert post.call_count == 3
