# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.responses import StreamingResponse


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_list_runtime_work_endpoint_uses_current_user(
    test_client, test_token, monkeypatch
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "projects": [],
            "chats": [],
            "totalTasks": 0,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "list_runtime_work", service_mock
    )

    response = test_client.get("/api/runtime-work", headers=_auth_headers(test_token))

    assert response.status_code == 200
    assert response.json()["totalTasks"] == 0
    assert "client_origin" not in service_mock.await_args.kwargs


def test_pending_runtime_work_endpoint_keeps_authenticated_user_scope(
    test_client, test_token, monkeypatch
):
    from app.api.endpoints import runtime_work

    service = AsyncMock(return_value={"projects": [], "chats": [], "totalTasks": 0})
    monkeypatch.setattr(runtime_work.runtime_work_service, "list_runtime_work", service)
    response = test_client.get(
        "/api/runtime-work?pending_only=true&device_id=owned-device",
        headers=_auth_headers(test_token),
    )
    assert response.status_code == 200
    assert service.await_args.kwargs["pending_only"] is True
    assert service.await_args.kwargs["device_id"] == "owned-device"
    assert service.await_args.kwargs["user_id"] is not None


@pytest.mark.parametrize(
    ("http_method", "path", "rpc_method", "payload"),
    [
        (
            "post",
            "/api/runtime-work/worktrees/capabilities",
            "runtime.worktrees.capabilities",
            {"deviceId": "device-1"},
        ),
        (
            "post",
            "/api/runtime-work/worktrees/preflight",
            "runtime.worktrees.preflight",
            {
                "deviceId": "device-1",
                "sourcePath": "/repo",
                "ref": "main",
            },
        ),
        (
            "post",
            "/api/runtime-work/worktrees/preflight",
            "runtime.worktrees.preflight",
            {"deviceId": "device-1", "sourcePath": "/repo", "includeBranches": True},
        ),
        (
            "post",
            "/api/runtime-work/worktrees/settings",
            "runtime.worktrees.settings.get",
            {"deviceId": "device-1"},
        ),
        (
            "put",
            "/api/runtime-work/worktrees/settings",
            "runtime.worktrees.settings.update",
            {
                "deviceId": "device-1",
                "autoCleanupEnabled": False,
                "keepCount": 7,
            },
        ),
        (
            "post",
            "/api/runtime-work/worktrees/list",
            "runtime.worktrees.list",
            {"deviceId": "device-1"},
        ),
        (
            "post",
            "/api/runtime-work/worktrees/prepare",
            "runtime.worktrees.prepare",
            {
                "deviceId": "device-1",
                "sourcePath": "/repo",
                "worktreeId": "task-1",
                "ref": "main",
                "permanent": False,
            },
        ),
        (
            "post",
            "/api/runtime-work/worktrees/delete",
            "runtime.worktrees.delete",
            {
                "deviceId": "device-1",
                "path": "/worktrees/task-1/repo",
                "preserveSnapshot": True,
            },
        ),
        (
            "post",
            "/api/runtime-work/worktrees/restore",
            "runtime.worktrees.restore",
            {
                "deviceId": "device-1",
                "path": "/worktrees/task-1/repo",
                "preserveSnapshot": True,
            },
        ),
    ],
)
def test_runtime_worktree_endpoints_relay_to_addressed_runtime(
    test_client,
    test_token,
    monkeypatch,
    http_method,
    path,
    rpc_method,
    payload,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "success": True,
            "deviceId": "device-1",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "call_runtime_worktree_rpc",
        service_mock,
    )

    response = getattr(test_client, http_method)(
        path,
        headers=_auth_headers(test_token),
        json=payload,
    )

    assert response.status_code == 200
    assert response.json()["deviceId"] == "device-1"
    service_mock.assert_awaited_once_with(
        user_id=service_mock.await_args.kwargs["user_id"],
        device_id="device-1",
        method=rpc_method,
        payload=payload,
    )


def test_create_runtime_task_preserves_delivery_context(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "deviceId": "device-1",
            "taskId": "task-1",
            "workspacePath": "/repo",
            "runtime": "codex",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "create_runtime_task", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/create",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/repo",
            "teamId": 1,
            "runtime": "codex",
            "message": "Continue the delivery",
            "deliveryId": "12345678-1234-1234-1234-123456789abc",
        },
    )

    assert response.status_code == 200
    request = service_mock.await_args.kwargs["request"]
    assert request.delivery_id == "12345678-1234-1234-1234-123456789abc"


def test_create_runtime_task_v3_accepts_team_on_canonical_endpoint(
    test_client,
    test_token,
    monkeypatch,
) -> None:
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "deviceId": "cloud-device-1",
            "taskId": "task-1",
            "workspacePath": "/repo",
            "runtime": "codex",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "create_runtime_task",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/create",
        headers=_auth_headers(test_token),
        json={
            "schemaVersion": 3,
            "wegentTeamId": 42,
            "deviceId": "cloud-device-1",
            "workspacePath": "/repo",
            "runtime": "codex",
            "message": "Run through the selected Team",
        },
    )

    assert response.status_code == 200
    assert service_mock.await_args.kwargs["request"].wegent_team_id == 42
    assert "team_id" not in service_mock.await_args.kwargs


def test_create_runtime_task_rejects_team_on_old_request_version(
    test_client,
    test_token,
) -> None:
    response = test_client.post(
        "/api/runtime-work/create",
        headers=_auth_headers(test_token),
        json={
            "schemaVersion": 2,
            "wegentTeamId": 42,
            "deviceId": "cloud-device-1",
            "workspacePath": "/repo",
            "runtime": "codex",
            "message": "Old request protocol",
        },
    )

    assert response.status_code == 422


@pytest.mark.parametrize("new_session", [True, False])
@pytest.mark.parametrize("team_id", [42, None])
@pytest.mark.parametrize("use_device_key", [False, True])
def test_materialize_runtime_task_returns_v2_executor_payload(
    test_client,
    test_token,
    monkeypatch,
    new_session,
    team_id,
    use_device_key,
    test_api_key,
) -> None:
    from app.api.endpoints import runtime_work

    service_mock = MagicMock(
        return_value=MagicMock(
            team_id=team_id,
            payload={
                "schemaVersion": 2,
                "runtime": "codex",
                "message": "Continue with the Team",
                "title": "Continue",
                "workspacePath": "/repo",
                "taskId": "task-1",
                "executionRequest": {
                    "task_id": "task-1",
                    "team_id": team_id or 0,
                    "new_session": new_session,
                    "model_config": {
                        "model_id": "deepseek-v4-pro",
                        "protocol": "openai-responses",
                    },
                },
            },
        )
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "materialize_runtime_task_create",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/materialize",
        headers=_auth_headers(test_api_key[0] if use_device_key else test_token),
        json={
            "schemaVersion": 3 if team_id else 2,
            "wegentTeamId": team_id,
            "newSession": new_session,
            "deviceId": "local-device-1",
            "workspacePath": "/repo",
            "taskId": "task-1",
            "runtime": "codex",
            "message": "Continue with the Team",
        },
    )

    assert response.status_code == 200
    payload = response.json()["payload"]
    assert payload["schemaVersion"] == 2
    assert "modelConfig" not in payload
    assert payload["executionRequest"]["model_config"] == {
        "model_id": "deepseek-v4-pro",
        "protocol": "openai-responses",
    }
    assert payload["executionRequest"]["new_session"] is new_session
    if team_id:
        assert response.json()["runtimeHandle"] == {"wegentTeam": {"id": team_id}}
    else:
        assert "runtimeHandle" not in response.json()
    request = service_mock.call_args.kwargs["request"]
    assert request.wegent_team_id == team_id
    assert request.new_session is new_session


def test_materialize_project_binding_requires_personal_control_proof(
    test_client, test_db, test_user, monkeypatch
):
    from app.api.endpoints import runtime_work
    from app.services.api_key_service import create_api_key_for_remote_device
    from app.services.auth.task_token import create_task_token

    _, key = create_api_key_for_remote_device(
        test_db, test_user.id, test_user.user_name
    )
    payload = {
        "deviceId": "device-1",
        "taskId": "task-1",
        "runtime": "codex",
        "message": "Create",
        "bindProjectSpace": True,
        "projectSpace": {"space_id": "42", "store": "backend"},
    }
    service = MagicMock(
        return_value=MagicMock(
            team_id=None,
            project_binding_id="binding-1",
            payload={
                "runtime": "codex",
                "message": "Create",
                "title": "Create",
                "executionRequest": {},
            },
        )
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "materialize_runtime_task_create", service
    )

    endpoint = "/api/runtime-work/materialize"
    denied = test_client.post(endpoint, headers=_auth_headers(key), json=payload)
    assert denied.status_code == 403
    service.assert_not_called()
    proof = create_task_token(
        0, 0, test_user.id, test_user.user_name, personal_runtime_control=True
    )
    accepted = test_client.post(
        endpoint,
        headers={**_auth_headers(key), "X-Wework-Control-Task": proof},
        json=payload,
    )
    assert accepted.status_code == 200
    assert accepted.json()["projectBindingId"] == "binding-1"
    service.assert_called_once()


def test_upsert_device_workspace_endpoint_returns_mapping(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = MagicMock(
        return_value={
            "id": 1,
            "userId": 7,
            "projectId": 3,
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "repoUrl": None,
            "repoRootFingerprint": None,
            "label": "MacBook",
            "createdAt": "2026-06-20T01:00:00",
            "updatedAt": "2026-06-20T01:00:00",
            "lastSeenAt": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "upsert_device_workspace", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/device-workspaces",
        headers=_auth_headers(test_token),
        json={
            "projectId": 3,
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "label": "MacBook",
        },
    )

    assert response.status_code == 200
    assert response.json()["workspacePath"] == "/repo/Wegent"
    assert service_mock.call_args.kwargs["payload"].device_id == "device-1"


def test_prepare_device_workspace_endpoint_dispatches_payload(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "mapping": {
                "id": 1,
                "userId": 7,
                "projectId": 3,
                "deviceId": "device-1",
                "workspacePath": "/repo/Wegent",
                "repoUrl": "https://github.com/wecode-ai/Wegent.git",
                "repoRootFingerprint": None,
                "label": "MacBook",
                "createdAt": "2026-06-20T01:00:00",
                "updatedAt": "2026-06-20T01:00:00",
                "lastSeenAt": None,
            },
            "preparedAction": "cloned",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "prepare_device_workspace", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/device-workspaces/prepare",
        headers=_auth_headers(test_token),
        json={
            "projectId": 3,
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "action": "select",
            "label": "MacBook",
        },
    )

    assert response.status_code == 200
    assert response.json()["preparedAction"] == "cloned"
    payload = service_mock.await_args.kwargs["payload"]
    assert payload.project_id == 3
    assert payload.device_id == "device-1"
    assert payload.workspace_path == "/repo/Wegent"
    assert payload.action == "select"


def test_delete_device_workspace_endpoint_dispatches_payload(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = MagicMock(return_value=True)
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "delete_device_workspace",
        service_mock,
    )

    response = test_client.request(
        "DELETE",
        "/api/runtime-work/device-workspaces",
        headers=_auth_headers(test_token),
        params={
            "project_id": 3,
            "device_id": "device-1",
            "workspace_path": "/repo/Wegent",
        },
    )

    assert response.status_code == 200
    assert response.json() == {"deleted": True}
    assert service_mock.call_args.kwargs["project_id"] == 3
    assert service_mock.call_args.kwargs["device_id"] == "device-1"
    assert service_mock.call_args.kwargs["workspace_path"] == "/repo/Wegent"


def test_runtime_transcript_endpoint_dispatches_address(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "taskId": "codex-1",
            "workspacePath": "/repo/Wegent",
            "runtime": "codex",
            "turns": [{"id": "turn-1", "items": [], "status": "done"}],
            "running": False,
            "historyUnavailable": False,
            "turnNavigation": [{"turnId": "turn-1", "messageIndex": 0}],
            "messages": [],
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "get_runtime_transcript", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/transcript",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "taskId": "codex-1",
            "limit": 25,
            "beforeCursor": "offset:120",
        },
    )

    assert response.status_code == 200
    assert response.json()["turns"][0]["id"] == "turn-1"
    assert response.json()["running"] is False
    assert response.json()["turnNavigation"][0]["turnId"] == "turn-1"
    assert response.json()["taskId"] == "codex-1"
    assert service_mock.await_args.kwargs["address"].local_task_id == "codex-1"
    assert service_mock.await_args.kwargs["address"].limit == 25
    assert service_mock.await_args.kwargs["address"].before_cursor == "offset:120"


def test_runtime_search_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "items": [
                {
                    "address": {
                        "deviceId": "device-1",
                        "workspacePath": "/repo/Wegent",
                        "taskId": "codex-1",
                    },
                    "runtime": "codex",
                    "title": "执行 pwd",
                    "snippet": "执行 pwd",
                    "matchStart": 3,
                    "matchEnd": 6,
                    "messageId": "m1",
                    "messageRole": "user",
                    "messageCreatedAt": "2026-06-21T12:00:00Z",
                    "updatedAt": "2026-06-21T12:00:01Z",
                    "deviceName": "MacBook",
                    "workspacePath": "/repo/Wegent",
                    "project": {"id": 1, "name": "Wegent"},
                }
            ]
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "search_runtime_work", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/search",
        headers=_auth_headers(test_token),
        json={"query": "pwd", "limit": 20},
    )

    assert response.status_code == 200
    assert response.json()["items"][0]["snippet"] == "执行 pwd"
    request = service_mock.await_args.kwargs["request"]
    assert request.query == "pwd"
    assert request.limit == 20


def test_runtime_archive_endpoint_dispatches_address(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "codex-1",
            "workspacePath": "/repo/Wegent",
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "archive_runtime_task", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/archive",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "taskId": "codex-1",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    assert service_mock.await_args.kwargs["address"].local_task_id == "codex-1"


def test_runtime_rename_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "codex-1",
            "workspacePath": "/repo/Wegent",
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "rename_runtime_task", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/rename",
        headers=_auth_headers(test_token),
        json={
            "address": {
                "deviceId": "device-1",
                "workspacePath": "/repo/Wegent",
                "taskId": "codex-1",
            },
            "title": "对齐需求核心点",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    request = service_mock.await_args.kwargs["request"]
    assert request.address.local_task_id == "codex-1"
    assert request.title == "对齐需求核心点"


def test_runtime_cancel_endpoint_dispatches_address(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "codex-1",
            "workspacePath": "/repo/Wegent",
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "cancel_runtime_task", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/cancel",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "taskId": "codex-1",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    assert service_mock.await_args.kwargs["address"].local_task_id == "codex-1"


def test_runtime_force_start_endpoint_dispatches_address(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "codex-1",
            "workspacePath": "/repo/Wegent",
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "force_start_runtime_task", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/force-start",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "taskId": "codex-1",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    assert service_mock.await_args.kwargs["address"].local_task_id == "codex-1"


def test_runtime_queue_reorder_endpoint_dispatches_position(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "codex-3",
            "workspacePath": "/repo/Wegent",
            "orderedTaskIds": ["codex-3", "codex-1", "codex-2"],
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "reorder_runtime_task_queue",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/queue/reorder",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/repo/Wegent",
            "taskId": "codex-3",
            "queuePosition": 1,
        },
    )

    assert response.status_code == 200
    assert response.json()["orderedTaskIds"] == ["codex-3", "codex-1", "codex-2"]
    request = service_mock.await_args.kwargs["request"]
    assert request.local_task_id == "codex-3"
    assert request.queue_position == 1


def test_runtime_send_endpoint_preserves_async_guidance_receipt(
    test_client, test_token, monkeypatch
):
    from app.api.endpoints import runtime_work

    answer = {
        "delivery": "async",
        "itemId": "question-1",
        "interactionScope": "turn-1",
        "answers": {"q": {"answers": ["Proceed"]}},
    }
    service = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "task-1",
            "guidanceId": "answer-1",
            "turnId": "turn-1",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "send_runtime_message", service
    )
    response = test_client.post(
        "/api/runtime-work/send",
        headers=_auth_headers(test_token),
        json={
            "address": {"deviceId": "device-1", "taskId": "task-1"},
            "message": "Proceed",
            "requestUserInputResponse": answer,
            "clientUserMessageId": "answer-1",
        },
    )
    assert response.status_code == 200
    assert response.json()["guidanceId"] == "answer-1"
    assert response.json()["turnId"] == "turn-1"
    request = service.await_args.kwargs["request"]
    assert request.request_user_input_response == answer
    assert request.client_user_message_id == "answer-1"


def test_runtime_guidance_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "success": True,
            "taskId": "codex-1",
            "guidanceId": "guide-1",
            "turnId": "turn-1",
            "error": None,
            "code": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "send_runtime_guidance", service_mock
    )

    response = test_client.post(
        "/api/runtime-work/guidance",
        headers=_auth_headers(test_token),
        json={
            "address": {
                "deviceId": "device-1",
                "workspacePath": "/repo/Wegent",
                "taskId": "codex-1",
            },
            "message": "use this context",
            "clientGuidanceId": "guide-1",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    request = service_mock.await_args.kwargs["request"]
    assert request.address.local_task_id == "codex-1"
    assert request.client_guidance_id == "guide-1"


def test_runtime_interrupt_and_send_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={"accepted": True, "taskId": "codex-1", "error": None}
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "interrupt_and_send_runtime_message",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/interrupt-and-send",
        headers=_auth_headers(test_token),
        json={
            "address": {
                "deviceId": "device-1",
                "workspacePath": "/repo/Wegent",
                "taskId": "codex-1",
            },
            "message": "change direction now",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    request = service_mock.await_args.kwargs["request"]
    assert request.address.local_task_id == "codex-1"
    assert request.message == "change direction now"


def test_archived_conversations_list_endpoint_dispatches_filters(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "items": [],
            "projectGroups": [],
            "total": 0,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "list_archived_conversations",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/archived-conversations/list",
        headers=_auth_headers(test_token),
        json={"search": "hello", "source": "local", "sort": "updated"},
    )

    assert response.status_code == 200
    assert response.json()["total"] == 0
    request = service_mock.await_args.kwargs["request"]
    assert request.search == "hello"
    assert request.source == "local"


def test_archived_conversations_delete_bulk_endpoint_dispatches_items(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "requestedCount": 1,
            "acceptedCount": 1,
            "deletedCount": 1,
            "results": [],
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "delete_archived_conversations_bulk",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/archived-conversations/delete-bulk",
        headers=_auth_headers(test_token),
        json={
            "items": [
                {
                    "deviceId": "device-1",
                    "workspacePath": "/repo/Wegent",
                    "taskId": "codex-1",
                }
            ]
        },
    )

    assert response.status_code == 200
    assert response.json()["deletedCount"] == 1
    request = service_mock.await_args.kwargs["request"]
    assert request.items[0].local_task_id == "codex-1"


def test_runtime_workspace_open_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "deviceId": "device-1",
            "workspacePath": "/Users/crystal/Documents/hello-0",
            "runtime": "codex",
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "open_runtime_workspace",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/workspaces/open",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/Users/crystal/Documents/hello-0",
            "runtime": "codex",
            "label": "Hello project",
        },
    )

    assert response.status_code == 200
    assert response.json()["threadId"] is None
    request = service_mock.await_args.kwargs["request"]
    assert request.device_id == "device-1"
    assert request.workspace_path == "/Users/crystal/Documents/hello-0"
    assert request.label == "Hello project"


def test_runtime_workspace_search_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "files": [
                {
                    "root": "/repo/Wegent",
                    "path": "frontend/src/auth.ts",
                    "fileName": "auth.ts",
                    "matchType": "file",
                    "score": 91,
                }
            ]
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "search_runtime_workspace",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/workspace/search",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "root": "/repo/Wegent",
            "query": "auth",
        },
    )

    assert response.status_code == 200
    assert response.json()["files"][0]["fileName"] == "auth.ts"
    request = service_mock.await_args.kwargs["request"]
    assert request.device_id == "device-1"
    assert request.query == "auth"


def test_runtime_workspace_rename_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "deviceId": "device-1",
            "workspacePath": "/Users/crystal/Documents/hello-0",
            "runtime": "codex",
            "threadId": None,
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "rename_runtime_workspace",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/workspaces/rename",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "workspacePath": "/Users/crystal/Documents/hello-0",
            "runtime": "codex",
            "name": "Hello project",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    request = service_mock.await_args.kwargs["request"]
    assert request.device_id == "device-1"
    assert request.workspace_path == "/Users/crystal/Documents/hello-0"
    assert request.name == "Hello project"


def test_runtime_workspace_remove_endpoint_dispatches_request(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "accepted": True,
            "deviceId": "device-1",
            "workspacePath": "/Users/crystal/Documents/hello-0",
            "runtime": "codex",
            "threadId": None,
            "error": None,
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "remove_runtime_workspace",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/workspaces/remove",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "projectKey": "remote-project-id",
            "workspacePath": "/Users/crystal/Documents/hello-0",
            "runtime": "codex",
        },
    )

    assert response.status_code == 200
    assert response.json()["accepted"] is True
    request = service_mock.await_args.kwargs["request"]
    assert request.device_id == "device-1"
    assert request.project_key == "remote-project-id"
    assert request.workspace_path == "/Users/crystal/Documents/hello-0"


def test_runtime_global_im_notification_endpoint_dispatches_payload(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "global": {
                "enabled": True,
                "sessionKey": "session-1",
                "session": None,
            },
            "runtimeTaskSubscriptions": [],
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "update_global_im_notification",
        service_mock,
    )

    response = test_client.put(
        "/api/runtime-work/im-notifications/global",
        headers=_auth_headers(test_token),
        json={"enabled": True, "sessionKey": "session-1"},
    )

    assert response.status_code == 200
    payload = service_mock.await_args.kwargs["request"]
    assert payload.enabled is True
    assert payload.session_key == "session-1"


@pytest.mark.parametrize("enabled", [True, False])
def test_runtime_global_im_switch_uses_shared_connections_without_a_target(
    test_client,
    test_token,
    fake_im_session_cache,
    enabled,
):
    response = test_client.put(
        "/api/runtime-work/im-notifications/global",
        headers=_auth_headers(test_token),
        json={"enabled": enabled},
    )
    assert response.status_code == 200
    assert response.json()["global"] == {
        "enabled": enabled,
        "sessionKey": None,
        "session": None,
    }


def test_runtime_task_im_notification_subscribe_endpoint_dispatches_address(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "address": {
                "deviceId": "device-1",
                "taskId": "codex-1",
            },
            "subscribed": True,
            "sessionKeys": ["session-1"],
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "subscribe_runtime_task_im_notification",
        service_mock,
    )

    response = test_client.put(
        "/api/runtime-work/im-notifications/runtime-task",
        headers=_auth_headers(test_token),
        json={
            "address": {
                "deviceId": "device-1",
                "taskId": "codex-1",
            },
            "sessionKeys": ["session-1"],
        },
    )

    assert response.status_code == 200
    request = service_mock.await_args.kwargs["request"]
    assert request.address.device_id == "device-1"
    assert request.address.local_task_id == "codex-1"
    assert request.session_keys == ["session-1"]


def test_runtime_task_im_notification_unsubscribe_endpoint_dispatches_address(
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service_mock = AsyncMock(
        return_value={
            "address": {
                "deviceId": "device-1",
                "taskId": "codex-1",
            },
            "subscribed": False,
            "sessionKeys": [],
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service,
        "unsubscribe_runtime_task_im_notification",
        service_mock,
    )

    response = test_client.post(
        "/api/runtime-work/im-notifications/runtime-task/unsubscribe",
        headers=_auth_headers(test_token),
        json={
            "deviceId": "device-1",
            "taskId": "codex-1",
        },
    )

    assert response.status_code == 200
    address = service_mock.await_args.kwargs["address"]
    assert address.device_id == "device-1"
    assert address.local_task_id == "codex-1"


@pytest.mark.parametrize("endpoint", ["chat/completions", "messages", "v1/messages"])
@pytest.mark.parametrize("inference_only", [False, True])
def test_llm_responses_proxy_endpoint_streams_from_provider(
    test_client,
    test_token,
    monkeypatch,
    endpoint,
    inference_only,
    test_user,
):
    from app.core.security import create_access_token
    from app.services import llm_proxy_service

    if inference_only:
        test_token = create_access_token(
            {"sub": test_user.user_name, "scope": "model:inference", "model_kind_id": 7}
        )
        connections = test_client.get(
            "/api/plugin-connections", headers=_auth_headers(test_token)
        )
        assert connections.status_code == 401

    async def stream():
        yield b"data: ok\n\n"

    proxy_mock = AsyncMock(
        return_value=StreamingResponse(stream(), media_type="text/event-stream")
    )
    monkeypatch.setattr(
        llm_proxy_service,
        "proxy_llm_responses",
        proxy_mock,
    )

    response = test_client.post(
        f"/api/runtime-work/llm-responses-proxy/{endpoint}",
        headers={
            "content-type": "application/json",
            "accept": "text/event-stream",
            "authorization": f"Bearer {test_token}",
        },
        json={"model": "gpt-4-turbo", "input": "hello"},
    )

    assert response.status_code == 200
    assert response.content == b"data: ok\n\n"
    proxy_mock.assert_awaited_once()
    call_args = proxy_mock.await_args
    assert call_args.args[0].headers["authorization"] == f"Bearer {test_token}"
    assert call_args.args[2].id > 0
    assert call_args.kwargs["model_kind_id"] == (7 if inference_only else None)


@pytest.mark.parametrize("endpoint", ["chat/completions", "messages", "v1/messages"])
def test_llm_responses_proxy_endpoint_rejects_missing_authorization(
    test_client, endpoint
):
    response = test_client.post(
        f"/api/runtime-work/llm-responses-proxy/{endpoint}",
        headers={"content-type": "application/json", "accept": "text/event-stream"},
        json={"model": "gpt-4-turbo", "input": "hello"},
    )

    assert response.status_code == 401


@pytest.mark.parametrize("path", ["archive", "archived-conversations/archive"])
def test_task_bound_archive_cleanup_survives_http_projection(
    path,
    test_client,
    test_token,
    monkeypatch,
):
    from app.api.endpoints import runtime_work

    service = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "task-1",
            "cleanupError": "Snapshot unavailable",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "archive_runtime_task", service
    )
    response = test_client.post(
        f"/api/runtime-work/{path}",
        headers=_auth_headers(test_token),
        json={"deviceId": "device-1", "taskId": "task-1", "cleanupWorktree": True},
    )
    assert response.status_code == 200
    assert service.await_args.kwargs["address"].cleanup_worktree is True
    assert response.json()["accepted"] is True
    assert response.json()["cleanupError"] == "Snapshot unavailable"


@pytest.mark.parametrize("cleanup", ["true", "false", 1, 0])
def test_archive_runtime_task_rejects_non_boolean_cleanup(
    test_client, test_token, monkeypatch, cleanup
):
    from app.api.endpoints import runtime_work

    service = AsyncMock()
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "archive_runtime_task", service
    )
    response = test_client.post(
        "/api/runtime-work/archive",
        headers=_auth_headers(test_token),
        json={"deviceId": "device-1", "taskId": "task-1", "cleanupWorktree": cleanup},
    )
    assert response.status_code == 422
    service.assert_not_awaited()


def test_runtime_send_device_key_requires_im_question_answer_and_rejects_invalid_key(
    test_client, test_db, test_user, monkeypatch
):
    from app.api.endpoints import runtime_work
    from app.services.api_key_service import create_api_key_for_remote_device

    _, device_key = create_api_key_for_remote_device(
        test_db, test_user.id, test_user.user_name
    )
    service = AsyncMock(
        return_value={
            "accepted": True,
            "taskId": "task-1",
            "turnId": "turn-2",
        }
    )
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "send_runtime_message", service
    )

    payload = {
        "address": {"deviceId": "device-1", "taskId": "task-1"},
        "message": "Continue",
    }

    # Device key without imQuestionAnswer is forbidden.
    forbidden = test_client.post(
        "/api/runtime-work/send",
        headers=_auth_headers(device_key),
        json=payload,
    )
    assert forbidden.status_code == 403
    assert forbidden.json()["detail"] == "Device keys require an IM question answer"
    service.assert_not_awaited()

    # Invalid device key returns 401.
    unauthorized = test_client.post(
        "/api/runtime-work/send",
        headers=_auth_headers("wg-invalid-device-key"),
        json={
            **payload,
            "imQuestionAnswer": {"replyToken": "tok-1", "questionId": "q-1"},
        },
    )
    assert unauthorized.status_code == 401
    assert unauthorized.json()["detail"] == "Invalid or expired API key"
    service.assert_not_awaited()

    # Valid device key with imQuestionAnswer passes through with the key owner's id.
    allowed = test_client.post(
        "/api/runtime-work/send",
        headers=_auth_headers(device_key),
        json={
            **payload,
            "imQuestionAnswer": {"replyToken": "tok-1", "questionId": "q-1"},
        },
    )
    assert allowed.status_code == 200
    assert allowed.json()["accepted"] is True
    assert service.await_args.kwargs["user_id"] == test_user.id
    assert (
        service.await_args.kwargs["request"].im_question_answer.reply_token == "tok-1"
    )
    assert service.await_args.kwargs["request"].im_question_answer.question_id == "q-1"


def test_runtime_send_requires_a_same_owner_personal_control_task(
    test_client, test_db, test_user, monkeypatch
):
    from app.api.endpoints import runtime_work
    from app.services.api_key_service import create_api_key_for_remote_device
    from app.services.auth.task_token import create_task_token

    _, device_key = create_api_key_for_remote_device(
        test_db, test_user.id, test_user.user_name
    )
    service = AsyncMock(return_value={"accepted": True, "taskId": "task-1"})
    monkeypatch.setattr(
        runtime_work.runtime_work_service, "send_runtime_message", service
    )
    payload = {
        "address": {"deviceId": "device-1", "taskId": "task-1"},
        "message": "Continue",
    }
    for owner, delegated, control, task_id, expected in [
        (test_user.id, False, True, 0, 200),
        (test_user.id + 1, False, True, 0, 403),
        (test_user.id, True, True, 0, 403),
        (test_user.id, False, True, 123, 403),
        (test_user.id, False, False, 0, 403),
    ]:
        proof = create_task_token(
            task_id,
            0,
            owner,
            test_user.user_name,
            project_group_execution=delegated,
            personal_runtime_control=control,
        )
        response = test_client.post(
            "/api/runtime-work/send",
            headers={**_auth_headers(device_key), "X-Wework-Control-Task": proof},
            json=payload,
        )
        assert response.status_code == expected
    service.assert_awaited_once()
    assert service.await_args.kwargs["user_id"] == test_user.id
    assert service.await_args.kwargs["from_control_task"] is True


def test_devices_online_accepts_valid_device_key_and_rejects_invalid_key(
    test_client, test_db, test_user, monkeypatch
):
    from app.api.endpoints import devices as devices_endpoint
    from app.services.api_key_service import create_api_key_for_remote_device

    _, device_key = create_api_key_for_remote_device(
        test_db, test_user.id, test_user.user_name
    )
    online_mock = AsyncMock(
        return_value=[
            {
                "id": 1,
                "device_id": "cloud-dev-1",
                "name": "Cloud Device",
                "status": "online",
            }
        ]
    )
    monkeypatch.setattr(
        devices_endpoint.device_service, "get_online_devices", online_mock
    )

    ok_response = test_client.get(
        "/api/devices/online",
        headers=_auth_headers(device_key),
    )
    assert ok_response.status_code == 200
    body = ok_response.json()
    assert body["total"] == 1
    assert body["items"][0]["device_id"] == "cloud-dev-1"
    online_mock.assert_awaited_once()
    assert online_mock.await_args.args[1] == test_user.id

    bad_response = test_client.get(
        "/api/devices/online",
        headers=_auth_headers("wg-invalid-device-key"),
    )
    assert bad_response.status_code == 401
    assert bad_response.json()["detail"] == "Invalid or expired API key"
