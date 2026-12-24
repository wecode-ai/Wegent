# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import Mock

import httpx
import pytest
from fastapi import HTTPException

from app.core.security import get_current_user
from app.ipc import auth


def _transport(monkeypatch, handler):
    def create(uds, trust_env):
        assert uds == "/private/session.sock"
        assert trust_env is False
        return httpx.MockTransport(handler)

    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/session.sock")
    monkeypatch.setattr(auth.httpx, "HTTPTransport", create)


def test_session_uses_header_and_loads_verified_id(monkeypatch, test_db, test_user):
    def reply(request):
        assert request.method == "POST"
        assert request.url.path == "/uds/auth/session"
        assert not request.url.query and request.content == b""
        assert request.headers["Authorization"] == "Bearer session-token"
        return httpx.Response(
            200, json={"user_id": test_user.id, "user_name": test_user.user_name}
        )

    _transport(monkeypatch, reply)
    assert get_current_user("session-token", test_db) is test_user


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (401, {"detail": "User not activated"}, 401),
        (401, {"detail": "Could not validate credentials"}, 401),
        (403, {"detail": "Forbidden"}, 403),
        (500, {}, 503),
        (200, {"user_id": True}, 503),
    ],
)
def test_session_rejections(monkeypatch, status, body, expected):
    _transport(monkeypatch, lambda request: httpx.Response(status, json=body))
    db = Mock()
    with pytest.raises(HTTPException) as error:
        get_current_user("session-token", db)
    assert error.value.status_code == expected
    if expected == 401:
        assert error.value.headers == {"WWW-Authenticate": "Bearer"}
        assert error.value.detail == body["detail"]
    db.get.assert_not_called()


def test_transport_failure_cannot_accept_valid_local_jwt(
    monkeypatch, test_db, test_token
):
    def fail(request):
        raise httpx.ConnectError("unavailable")

    _transport(monkeypatch, fail)
    with pytest.raises(HTTPException) as error:
        get_current_user(test_token, test_db)
    assert error.value.status_code == 503


@pytest.mark.parametrize("status", [401, 403, 503])
def test_mixed_auth_only_tries_next_credential_on_401(monkeypatch, status):
    from app.ipc.auth import optional_session_user

    _transport(monkeypatch, lambda request: httpx.Response(status, json={}))
    if status == 401:
        assert optional_session_user(Mock(), "other-token") is None
    else:
        with pytest.raises(HTTPException) as error:
            optional_session_user(Mock(), "other-token")
        assert error.value.status_code == status


def test_mcp_task_scope_and_session_gate(monkeypatch):
    from app.core.security import create_access_token
    from app.mcp_server.auth import authenticate_mcp_token
    from app.services.auth.task_token import create_task_token

    token = create_task_token(12, 14, 33, "alice")
    calls = []

    def reply(request):
        calls.append(request.url.path)
        assert not request.content
        if request.url.path == "/uds/auth/task":
            assert request.headers["Authorization"] == f"Bearer {token}"
            return httpx.Response(
                200,
                json={
                    "task_id": 12,
                    "subtask_id": 14,
                    "user_id": 33,
                    "user_name": "alice",
                    "dispatch_id": "d",
                    "dispatch_role": "manager",
                    "manager_agent_id": "a",
                    "project_group_execution": None,
                    "expire_at": 120,
                },
            )
        return httpx.Response(200, json={"user_id": 33, "user_name": "alice"})

    _transport(monkeypatch, reply)
    task = authenticate_mcp_token(token, allow_user_token=True)
    assert task.auth_type == "task" and task.project_group_execution is None
    assert task.manager_agent_id == "a" and task.task_identity.expire_at == 120
    session = create_access_token({"sub": "alice"})
    assert authenticate_mcp_token(session) is None
    assert authenticate_mcp_token(session, allow_user_token=True).auth_type == "user"
    assert calls == ["/uds/auth/task", "/uds/auth/session"]


def test_mcp_invalid_task_is_never_retried_as_session(monkeypatch):
    from app.mcp_server.auth import authenticate_mcp_token
    from app.services.auth.task_token import create_task_token

    def reject(request):
        assert request.url.path == "/uds/auth/task"
        return httpx.Response(401, json={"detail": "Could not validate credentials"})

    _transport(monkeypatch, reject)
    token = create_task_token(1, 2, 3, "alice")
    assert authenticate_mcp_token(token, allow_user_token=True) is None
