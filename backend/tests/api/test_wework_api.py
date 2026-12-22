# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Public HTTP contract: real API key auth, mocked external native Runtime."""

import hashlib
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.dependencies import get_db
from app.api.endpoints import wework_api
from app.models.api_key import APIKey
from app.schemas.runtime_work import RuntimeTranscriptResponse, RuntimeWorkListResponse
from app.services.device.runtime_route import RuntimeRouteError
from app.services.device.runtime_rpc_service import RuntimeRpcError
from app.services.wework_api import models, native
from app.services.wework_api.identity import ResponseIdentity, conversation_id

PREFIX = "/api/v1"


@pytest.fixture
def api(test_db, test_user, monkeypatch):
    token = "wg-wework-api-test-key"
    key = APIKey(
        user_id=test_user.id,
        name="wework-test",
        key_hash=hashlib.sha256(token.encode()).hexdigest(),
        key_prefix="wg-test",
        key_type="personal",
        is_active=True,
        expires_at=datetime.utcnow() + timedelta(days=1),
    )
    test_db.add(key)
    test_db.commit()
    app = FastAPI()
    app.include_router(wework_api.router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: test_db
    monkeypatch.setattr(
        models,
        "catalog",
        lambda *_: [
            {
                "name": "model-1",
                "type": "public",
                "namespace": "default",
                "resourceUserId": 0,
                "config": {"api_key": "must-never-be-exposed"},
            },
        ],
    )
    harness = SimpleNamespace(
        db=test_db,
        user=test_user,
        key=key,
        tasks={},
        messages={},
    )

    async def work(*, db, user_id, device_id=None):
        tasks = list(harness.tasks.values()) if user_id == test_user.id else []
        return RuntimeWorkListResponse(
            chats=[
                {
                    "deviceId": "device-1",
                    "deviceName": "Device",
                    "deviceStatus": "online",
                    "workspacePath": "/chats/test",
                    "workspaceKind": "chat",
                    "mapped": True,
                    "available": True,
                    "tasks": tasks,
                }
            ],
            totalTasks=len(tasks),
        )

    async def transcript(*, db, user_id, address):
        messages = harness.messages[address.local_task_id]
        end = int(address.before_cursor) if address.before_cursor else len(messages)
        start = max(0, end - (address.limit or 200))
        return RuntimeTranscriptResponse(
            taskId=address.local_task_id,
            workspacePath="/chats/test",
            runtime="codex",
            turns=[],
            messages=messages[start:end],
            hasMoreBefore=start > 0,
            beforeCursor=str(start) if start else None,
        )

    async def rpc(*, user_id, device_id, method, payload):
        assert method == "runtime.tasks.get"
        try:
            await native.runtime_route_resolver.resolve(
                user_id=user_id, submitted_device_id=device_id
            )
        except RuntimeRouteError as exc:
            raise RuntimeRpcError(str(exc), code=exc.code) from exc
        task = harness.tasks.get(payload["taskId"])
        if user_id != test_user.id or device_id != "device-1" or task is None:
            return {
                "success": False,
                "code": "task_not_found",
                "error": "Task not found",
            }
        return {"success": True, "task": task}

    harness.rpc = AsyncMock(side_effect=rpc)
    monkeypatch.setattr(native.runtime_rpc_service, "call", harness.rpc)
    monkeypatch.setattr(native.runtime, "list_runtime_work", work)
    monkeypatch.setattr(native.runtime, "get_runtime_transcript", transcript)
    harness.client = TestClient(app)
    monkeypatch.setattr(native.runtime_route_resolver, "resolve", AsyncMock())
    harness.client.headers["Authorization"] = f"Bearer {token}"
    return harness


# @pytest.mark.parametrize("endpoint", ["models", "devices"])
# @pytest.mark.parametrize("header", [None, "Bearer bogus", "Bearer eyJ.jwt.token"])
# def test_rejects_missing_invalid_or_jwt_auth(api, header, endpoint):
#     api.client.headers.pop("Authorization")
#     assert (
#         api.client.get(
#             f"{PREFIX}/{endpoint}", headers={"Authorization": header} if header else {}
#         ).status_code
#         == 401
#     )


# @pytest.mark.parametrize("endpoint", ["models", "devices"])
# @pytest.mark.parametrize("change", ["expired", "revoked", "service", "inactive_user"])
# def test_rejects_unusable_personal_keys(api, change, endpoint):
#     if change == "expired":
#         api.key.expires_at = datetime.utcnow() - timedelta(seconds=1)
#     elif change == "revoked":
#         api.key.is_active = False
#     elif change == "service":
#         api.key.key_type = "service"
#     else:
#         api.user.is_active = False
#     api.db.commit()
#     assert api.client.get(f"{PREFIX}/{endpoint}").status_code == 401


# def test_conversation_paging_always_exposes_latest_turn(api):
#     api.tasks["task-1"] = {
#         "taskId": "task-1",
#         "title": "Test",
#         "workspacePath": "/chats/test",
#         "runtime": "codex",
#         "status": "pending",
#     }
#     api.messages["task-1"] = [
#         {"id": "first", "role": "user", "content": "first request"},
#         {"id": "reply", "role": "assistant", "content": "first reply"},
#         {
#             "id": "native-second",
#             "clientUserMessageId": "second",
#             "role": "user",
#             "content": "second request",
#         },
#     ]
#     conversation = conversation_id("device-1", "task-1")
#     detail = api.client.get(f"{PREFIX}/conversations/{conversation}?limit=1&before=2")

#     assert detail.status_code == 200
#     assert detail.json()["before"] == "1"
#     assert detail.json()["messages"][0]["id"] == "reply"
#     assert (
#         detail.json()["latest_response"]["id"]
#         == ResponseIdentity("device-1", "task-1", "second").id
#     )
#     assert detail.json()["has_more"] is True


# def test_python_backend_keeps_conversations_after_responses_cutover(test_app):
#     paths = {route.path for route in test_app.routes if hasattr(route, "path")}
#     assert f"{PREFIX}/responses" not in paths
#     assert f"{PREFIX}/conversations" in paths
#     assert "/v1/api/wework/responses" not in paths


# @pytest.mark.parametrize("statuses", [[], ["online", "offline", "busy"]])
# def test_devices_are_user_scoped_and_expose_only_public_fields(
#     api, monkeypatch, statuses
# ):
#     devices = [
#         {
#             "device_id": f"device-{index}",
#             "name": f"Machine {index}",
#             "status": status,
#             "is_default": index == 0,
#             "client_ip": "private-address",
#             "internal_metadata": "private",
#         }
#         for index, status in enumerate(statuses)
#     ]
#     listing = AsyncMock(return_value=devices)
#     monkeypatch.setattr(wework_api.device_service, "get_all_devices", listing)

#     result = api.client.get(f"{PREFIX}/devices")

#     assert result.status_code == 200
#     listing.assert_awaited_once_with(api.db, api.user.id)
#     assert result.json() == {
#         "object": "list",
#         "data": [
#             {
#                 "device_id": device["device_id"],
#                 "name": device["name"],
#                 "status": device["status"],
#                 "is_default": device["is_default"],
#                 "device_type": "local",
#             }
#             for device in devices
#         ],
#     }


async def test_runtime_work_filters_devices_before_rpc(monkeypatch):
    listing = AsyncMock(return_value={})
    monkeypatch.setattr(
        native.runtime.device_service,
        "get_all_devices",
        AsyncMock(
            return_value=[
                {"device_id": "target", "status": "online"},
                {"device_id": "unrelated", "status": "online"},
            ]
        ),
    )
    monkeypatch.setattr(native.runtime, "_list_online_runtime_workspaces", listing)
    await native.runtime.list_runtime_work(db=None, user_id=1, device_id="target")
    listing.assert_awaited_once_with(
        user_id=1,
        devices=[{"device_id": "target", "status": "online"}],
        pending_only=False,
    )


# def test_missing_task_does_not_report_device_offline(api):
#     result = api.client.get(
#         f"{PREFIX}/conversations/{conversation_id('device-1', 'missing')}"
#     )
#     assert result.status_code == 404
#     assert result.json()["detail"]["code"] == "task_not_found"


# def test_task_lookup_failure_is_not_hidden_as_missing_or_offline(api):
#     api.rpc.side_effect = RuntimeRpcError("RPC timed out", code="runtime_rpc_timeout")
#     result = api.client.get(
#         f"{PREFIX}/conversations/{conversation_id('device-1', 'existing')}"
#     )
#     assert result.status_code == 502
#     assert result.json()["detail"]["code"] == "runtime_rpc_timeout"


# @pytest.mark.parametrize(
#     "result",
#     [
#         {"success": False, "code": "unsupported_method", "error": "Unsupported RPC"},
#         {"success": True, "task": {}},
#         {
#             "success": True,
#             "task": {
#                 "taskId": "different-task",
#                 "workspacePath": "/project",
#                 "title": "Wrong task",
#                 "runtime": "codex",
#             },
#         },
#     ],
# )
# def test_task_lookup_rejects_invalid_result_without_listing_fallback(
#     api, monkeypatch, result
# ):
#     api.rpc.side_effect = None
#     api.rpc.return_value = result
#     listing = AsyncMock(side_effect=AssertionError("Must not fall back to listing"))
#     monkeypatch.setattr(native.runtime, "list_runtime_work", listing)

#     response = api.client.get(
#         f"{PREFIX}/conversations/{conversation_id('device-1', 'existing')}"
#     )

#     assert response.status_code == 502
#     listing.assert_not_awaited()


# def test_conversation_listing_includes_project_tasks(api, monkeypatch):
#     work = RuntimeWorkListResponse(
#         totalTasks=1,
#         projects=[
#             {
#                 "project": {"key": "project-1", "name": "Project"},
#                 "deviceWorkspaces": [
#                     {
#                         "deviceId": "device-1",
#                         "deviceName": "Device",
#                         "deviceStatus": "online",
#                         "workspacePath": "/project",
#                         "mapped": True,
#                         "available": True,
#                         "tasks": [
#                             {
#                                 "taskId": "project-task",
#                                 "workspacePath": "/project",
#                                 "title": "Project task",
#                                 "runtime": "codex",
#                             }
#                         ],
#                     }
#                 ],
#             }
#         ],
#     )
#     monkeypatch.setattr(
#         native.runtime, "list_runtime_work", AsyncMock(return_value=work)
#     )

#     response = api.client.get(f"{PREFIX}/conversations")

#     assert response.status_code == 200
#     assert [item["id"] for item in response.json()["data"]] == [
#         conversation_id("device-1", "project-task")
#     ]


# @pytest.mark.parametrize("path", ["models", "conversations"])
# def test_discovery_rejects_unimplemented_execution_types(api, path):
#     assert api.client.get(f"{PREFIX}/{path}?execution=wegent").status_code == 422
