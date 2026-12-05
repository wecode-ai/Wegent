# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import AsyncMock
from uuid import UUID

import pytest


def _runtime_route(*, runtime_features=None, device_type=None):
    from app.schemas.device import DeviceType
    from app.services.device.runtime_route import RuntimeRoute

    return RuntimeRoute(
        logical_device_id="device-1",
        runtime_device_id="runtime-device-1",
        runtime_instance_id="runtime-instance-1",
        device_type=device_type or DeviceType.CLOUD,
        socket_id="socket-1",
        online_info={
            "socket_id": "socket-1",
            **(
                {"runtime_features": runtime_features}
                if runtime_features is not None
                else {}
            ),
        },
    )


def _compressed_runtime_rpc_response(response: dict):
    import base64
    import gzip
    import json

    raw = json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )
    compressed = gzip.compress(raw)
    return {
        "__runtimeRpcEncoding": "gzip+base64+json",
        "payload": base64.b64encode(compressed).decode("ascii"),
        "rawBytes": len(raw),
        "compressedBytes": len(compressed),
    }


def test_encode_runtime_rpc_response_compresses_large_browser_result() -> None:
    from app.services.device.runtime_rpc_service import (
        RUNTIME_RPC_COMPRESSED_ENCODING,
        RUNTIME_RPC_ENCODING_KEY,
        RuntimeRpcService,
        encode_runtime_rpc_response,
    )

    expected = {
        "success": True,
        "messages": [{"id": "m1", "content": "历史消息🙂" * 100000}],
    }

    encoded = encode_runtime_rpc_response(
        expected,
        method="runtime.tasks.transcript",
    )

    assert encoded[RUNTIME_RPC_ENCODING_KEY] == RUNTIME_RPC_COMPRESSED_ENCODING
    assert (
        RuntimeRpcService._decode_response(
            encoded,
            method="runtime.tasks.transcript",
        )
        == expected
    )


class _SocketManager:
    def __init__(self, *, connected: bool = True):
        self.connected = connected

    def is_connected(self, sid: str, namespace: str) -> bool:
        assert sid == "socket-1"
        assert namespace == "/local-executor"
        return self.connected


def _socketio_with_call(call: AsyncMock, *, connected: bool = True):
    return type(
        "Sio",
        (),
        {
            "call": call,
            "manager": _SocketManager(connected=connected),
        },
    )()


@pytest.mark.asyncio
async def test_runtime_create_envelope_only_carries_verified_personal_control(
    monkeypatch,
):
    from app.services.auth import create_task_token
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    valid = create_task_token(0, 0, 7, "owner", personal_runtime_control=True)
    for token, expected in (
        (valid, True),
        (valid.rsplit(".", 1)[0] + ".invalid", False),
        (create_task_token(0, 0, 8, "other", personal_runtime_control=True), False),
        (create_task_token(0, 0, 7, "owner"), False),
    ):
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method="runtime.tasks.create",
            payload={
                "runtime": "codex",
                "personalRuntimeControl": True,
                "executionRequest": {"auth_token": token},
            },
        )
        envelope = sio_call.await_args.args[1]
        assert (envelope.get("personalRuntimeControl") is True) is expected


@pytest.mark.asyncio
async def test_runtime_rpc_service_applies_account_proxy_to_remote_model_configs(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(
        module,
        "_load_remote_runtime_proxy_url",
        lambda user_id: (
            "socks5://proxy.internal:7890"
            if user_id == 7
            else pytest.fail("unexpected user")
        ),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create",
        payload={
            "runtime": "codex",
            "executionRequest": {
                "model_config": {
                    "proxy": {"url": "http://127.0.0.1:7897"},
                    "runtime_config": {
                        "codex": {
                            "use_user_config": True,
                            "configured": True,
                        }
                    },
                }
            },
            "friendlyTitleExecutionRequest": {"model_config": {}},
            "initialSupervisor": {"modelConfig": {}},
        },
    )

    emitted = sio_call.await_args.args[1]["payload"]
    for model_config in (
        emitted["executionRequest"]["model_config"],
        emitted["friendlyTitleExecutionRequest"]["model_config"],
        emitted["initialSupervisor"]["modelConfig"],
    ):
        assert model_config["proxy"] == {"url": "socks5://proxy.internal:7890"}
        assert model_config["runtime_config"]["codex"]["use_proxy"] is True
        assert model_config["runtime_config"]["codex"]["proxy_configured"] is True
    assert (
        emitted["executionRequest"]["model_config"]["runtime_config"]["codex"][
            "use_user_config"
        ]
        is True
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("device_type", ["REMOTE", "CLOUD"])
async def test_runtime_rpc_service_reaches_backend_model_gateway_directly(
    monkeypatch, device_type
):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType[device_type])),
    )
    monkeypatch.setattr(
        module, "_load_remote_runtime_proxy_url", lambda _user_id: "http://proxy:7890"
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))
    payload = {
        "executionRequest": {
            "model_config": {
                "base_url": "http://localhost:8000/api/runtime-work/llm-responses-proxy",
                "default_headers": {"X-Wegent-Model-Type": "public"},
                "proxy": {"url": "http://client-proxy:7890"},
                "proxy_url": "http://client-proxy:7890",
                "runtime_config": {"codex": {"configured": True}},
            }
        },
        "initialSupervisor": {
            "modelConfig": {"base_url": "https://provider.example/v1"}
        },
    }

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create",
        payload=payload,
    )

    emitted = sio_call.await_args.args[1]["payload"]
    gateway = emitted["executionRequest"]["model_config"]
    assert "proxy" not in gateway
    assert "proxy_url" not in gateway
    assert gateway["runtime_config"]["codex"] == {
        "configured": True,
        "use_proxy": False,
        "proxy_configured": False,
    }
    assert emitted["initialSupervisor"]["modelConfig"]["proxy"] == {
        "url": "http://proxy:7890"
    }
    assert payload["executionRequest"]["model_config"]["proxy"] == {
        "url": "http://client-proxy:7890"
    }


@pytest.mark.parametrize(
    ("model_config", "expected"),
    [
        (
            {
                "baseUrl": "https://backend/api/runtime-work/llm-responses-proxy/",
                "default_headers": {"x-wegent-model-type": "user"},
            },
            True,
        ),
        ({"base_url": "https://provider/v1"}, False),
        (
            {
                "base_url": "https://provider/v1",
                "default_headers": {"X-Wegent-Model-Type": "public"},
            },
            False,
        ),
        ({"base_url": "https://backend/api/runtime-work/llm-responses-proxy"}, False),
        (
            {
                "base_url": "http://[invalid",
                "default_headers": {"X-Wegent-Model-Type": "public"},
            },
            False,
        ),
    ],
)
def test_backend_model_gateway_identification(model_config, expected):
    from app.services.device.runtime_rpc_service import _uses_backend_model_gateway

    assert _uses_backend_model_gateway(model_config) is expected


@pytest.mark.asyncio
async def test_runtime_rpc_service_removes_client_proxy_without_account_proxy(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(module, "_load_remote_runtime_proxy_url", lambda _user_id: "")
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.send",
        payload={
            "executionRequest": {
                "model_config": {
                    "proxy": {"url": "http://127.0.0.1:7897"},
                    "proxy_url": "http://127.0.0.1:7897",
                }
            }
        },
    )

    model_config = sio_call.await_args.args[1]["payload"]["executionRequest"][
        "model_config"
    ]
    assert "proxy" not in model_config
    assert "proxy_url" not in model_config
    assert model_config["runtime_config"]["codex"] == {
        "use_proxy": False,
        "proxy_configured": False,
    }


@pytest.mark.asyncio
async def test_runtime_rpc_service_applies_account_proxy_to_automation_payloads(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(
        module,
        "_load_remote_runtime_proxy_url",
        lambda _user_id: "http://proxy.internal:7890",
    )
    sio_call = AsyncMock(return_value={"automation": {"id": "automation-1"}})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.automations.create",
        payload={
            "automation": {
                "taskPayload": {"executionRequest": {"model_config": {}}},
                "continuationPayload": {"executionRequest": {"model_config": {}}},
            }
        },
    )

    automation = sio_call.await_args.args[1]["payload"]["automation"]
    for model_config in (
        automation["taskPayload"]["executionRequest"]["model_config"],
        automation["continuationPayload"]["executionRequest"]["model_config"],
    ):
        assert model_config["proxy"] == {"url": "http://proxy.internal:7890"}


@pytest.mark.asyncio
async def test_runtime_rpc_service_preserves_local_device_proxy(monkeypatch):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.LOCAL)),
    )
    load_proxy = AsyncMock()
    monkeypatch.setattr(module, "_load_remote_runtime_proxy_url", load_proxy)
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.send",
        payload={
            "executionRequest": {
                "model_config": {
                    "proxy": {"url": "http://127.0.0.1:7897"},
                }
            }
        },
    )

    emitted = sio_call.await_args.args[1]["payload"]
    assert emitted["executionRequest"]["model_config"]["proxy"] == {
        "url": "http://127.0.0.1:7897"
    }
    load_proxy.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method", ["runtime.capacity.get", "runtime.tasks.transcript.search"]
)
async def test_runtime_rpc_service_rejects_app_device_when_remote_control_is_disabled(
    monkeypatch,
    method,
):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.APP)),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method=method,
            payload={},
        )

    assert exc_info.value.code == "remote_control_disabled"
    assert exc_info.value.retryable is False
    assert str(exc_info.value) == "Remote control is disabled for this app device"
    sio_call.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_rpc_service_allows_app_device_task_message_when_explicit(
    monkeypatch,
):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.APP)),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="app-device",
        method="runtime.tasks.send",
        payload={"taskId": "runtime-1", "message": "continue from IM"},
        allow_app_device_task_messaging=True,
    )

    assert result == {"accepted": True}
    request_id = sio_call.await_args.args[1]["request_id"]
    assert UUID(request_id).hex == request_id
    sio_call.assert_awaited_once_with(
        "runtime:rpc",
        {
            "method": "runtime.tasks.send",
            "payload": {"taskId": "runtime-1", "message": "continue from IM"},
            "appTaskAccessScope": "project-session",
            "request_id": request_id,
        },
        to="socket-1",
        namespace="/local-executor",
        timeout=35,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol_version", [None, True, "1", 1, 2])
async def test_runtime_rpc_sends_background_continuation_only_to_capable_socket(
    monkeypatch, protocol_version
):
    from app.schemas.device import RuntimeFeatures
    from app.services.device import runtime_rpc_service as module

    advertisement = {"schemaVersion": 4}
    if protocol_version is not None:
        advertisement["backgroundContinuation"] = {"protocolVersion": protocol_version}
    features = RuntimeFeatures.model_validate(advertisement).model_dump(
        by_alias=True, exclude_none=True
    )
    route = _runtime_route(runtime_features=features)
    monkeypatch.setattr(
        module.runtime_route_resolver, "resolve", AsyncMock(return_value=route)
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    rpc = module.RuntimeRpcService().call(
        user_id=7,
        device_id=route.logical_device_id,
        method="runtime.tasks.send",
        payload={
            "taskId": "task-1",
            "message": "continue",
            "backgroundContinuation": True,
        },
    )
    if type(protocol_version) is int and protocol_version == 1:
        assert await rpc == {"accepted": True}
        assert sio_call.await_args.kwargs["to"] == route.socket_id
        assert sio_call.await_args.args[1]["payload"]["backgroundContinuation"] is True
    else:
        with pytest.raises(module.RuntimeRpcError) as error:
            await rpc
        assert error.value.code == "unsupported_background_continuation"
        sio_call.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_rpc_service_keeps_other_app_device_methods_disabled(
    monkeypatch,
):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.APP)),
    )
    sio_call = AsyncMock(return_value={"success": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="app-device",
            method="runtime.capacity.get",
            payload={},
            allow_app_device_task_messaging=True,
        )

    assert exc_info.value.code == "remote_control_disabled"
    sio_call.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method",
    [
        "runtime.tasks.transcript",
        "runtime.tasks.transcript.search",
        "runtime.tasks.send",
        "runtime.tasks.guidance",
        "runtime.capacity.get",
        "runtime.files.read",
    ],
)
async def test_project_read_capability_does_not_grant_app_device_control(
    monkeypatch, method
):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.APP)),
    )
    sio_call = AsyncMock(return_value={"turns": []})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))
    request = dict(
        user_id=7,
        device_id="app-device",
        method=method,
        payload={"taskId": "runtime-1"},
        allow_app_device_task_reading=True,
    )
    if method in {"runtime.tasks.transcript", "runtime.tasks.transcript.search"}:
        assert await module.RuntimeRpcService().call(**request) == {"turns": []}
        sio_call.assert_awaited_once()
    else:
        with pytest.raises(module.RuntimeRpcError) as exc:
            await module.RuntimeRpcService().call(**request)
        assert exc.value.code == "remote_control_disabled"
        sio_call.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_rpc_service_sends_v2_to_capable_executor(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(
            return_value=_runtime_route(
                runtime_features={
                    "schemaVersion": 2,
                    "runtimeTaskCreate": {
                        "schemaVersions": [1, 2],
                        "features": {"goal": True},
                    },
                }
            )
        ),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create",
        payload={
            "schemaVersion": 2,
            "runtime": "codex",
            "message": "Implement",
            "initialGoal": {"objective": "Finish"},
        },
    )

    emitted = sio_call.await_args.args[1]["payload"]
    assert emitted["schemaVersion"] == 2
    assert emitted["initialGoal"] == {"objective": "Finish"}


@pytest.mark.asyncio
@pytest.mark.parametrize("capable", [False, True])
async def test_device_creation_intent_requires_capability_and_account_proxy(
    monkeypatch, capable
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(
            return_value=_runtime_route(
                runtime_features={
                    "runtimeTaskCreate": {
                        "schemaVersions": [1, 2],
                        "features": {"intentCompilation": capable},
                    }
                }
            )
        ),
    )
    monkeypatch.setattr(
        module,
        "_load_remote_runtime_proxy_url",
        lambda user_id: "http://account-proxy.invalid",
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))
    payload = {
        "schemaVersion": 2,
        "runtime": "codex",
        "message": "Create",
        "executionRequest": {"model_config": {}},
        "initialSupervisor": {"modelConfig": {}},
    }
    if not capable:
        with pytest.raises(module.RuntimeRpcError) as error:
            await module.RuntimeRpcService().call(
                user_id=7,
                device_id="device-1",
                method="runtime.tasks.create_from_intent",
                payload=payload,
            )
        assert error.value.code == "unsupported_runtime_task_create_features"
        sio_call.assert_not_awaited()
        return
    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create_from_intent",
        payload=payload,
    )
    emitted = sio_call.await_args.args[1]
    assert emitted["method"] == "runtime.tasks.create_from_intent"
    assert emitted["payload"]["creationProxyPolicy"] == {
        "url": "http://account-proxy.invalid"
    }
    for config in [
        emitted["payload"]["executionRequest"]["model_config"],
        emitted["payload"]["initialSupervisor"]["modelConfig"],
    ]:
        assert config["proxy"]["url"] == "http://account-proxy.invalid"
        assert config["runtime_config"]["codex"]["proxy_configured"] is True


@pytest.mark.asyncio
async def test_runtime_rpc_service_losslessly_downgrades_plain_v2(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create",
        payload={
            "schemaVersion": 2,
            "runtime": "codex",
            "message": "Implement",
        },
    )

    emitted = sio_call.await_args.args[1]["payload"]
    assert "schemaVersion" not in emitted


@pytest.mark.asyncio
async def test_runtime_rpc_service_preserves_v1_device_project_binding(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create",
        payload={
            "schemaVersion": 2,
            "runtime": "codex",
            "message": "Implement",
            "runtimeProjectKey": "local:wegent",
        },
    )

    emitted = sio_call.await_args.args[1]["payload"]
    assert "schemaVersion" not in emitted
    assert emitted["runtimeProjectKey"] == "local:wegent"


@pytest.mark.asyncio
async def test_runtime_rpc_service_rejects_lossy_v2_downgrade(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method="runtime.tasks.create",
            payload={
                "schemaVersion": 2,
                "runtime": "codex",
                "message": "Implement",
                "initialSupervisor": {"mode": "auto"},
            },
        )

    assert exc_info.value.code == "unsupported_runtime_task_create_features"
    assert exc_info.value.retryable is False
    assert exc_info.value.details["features"] == ["supervisor"]
    sio_call.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_rpc_service_returns_runtime_failure_ack(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(
        return_value={
            "success": False,
            "error": "Runtime send adapter is not available",
        }
    )
    sio = _socketio_with_call(sio_call)
    monkeypatch.setattr(module, "get_sio", lambda: sio)

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.send",
        payload={"localTaskId": "codex-1"},
        timeout_seconds=30,
    )

    assert result == {
        "success": False,
        "error": "Runtime send adapter is not available",
    }
    request_id = sio.call.await_args.args[1]["request_id"]
    assert UUID(request_id).hex == request_id
    sio.call.assert_awaited_once_with(
        "runtime:rpc",
        {
            "method": "runtime.tasks.send",
            "payload": {"localTaskId": "codex-1"},
            "request_id": request_id,
        },
        to="socket-1",
        namespace="/local-executor",
        timeout=35,
    )


@pytest.mark.asyncio
async def test_runtime_rpc_service_preserves_structured_worktree_unsupported_ack(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    expected = {
        "success": False,
        "error": {
            "code": "worktree_unsupported",
            "message": "Managed Worktrees are not supported by this Runtime",
            "retryable": False,
        },
    }
    sio_call = AsyncMock(return_value=expected)
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.worktrees.preflight",
        payload={"sourcePath": "/workspace/project"},
    )

    assert result == expected
    assert sio_call.await_count == 1


@pytest.mark.asyncio
async def test_runtime_rpc_service_decodes_compressed_ack(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    expected = {
        "success": True,
        "messages": [{"id": "m1", "content": "hello" * 200000}],
    }
    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio = _socketio_with_call(
        AsyncMock(return_value=_compressed_runtime_rpc_response(expected))
    )
    monkeypatch.setattr(module, "get_sio", lambda: sio)

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.transcript",
        payload={"localTaskId": "codex-1"},
        timeout_seconds=30,
    )

    assert result == expected


@pytest.mark.asyncio
async def test_runtime_rpc_service_preserves_oversized_response_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.device import runtime_rpc_service as module

    expected = {
        "success": False,
        "code": "runtime_rpc_response_too_large",
        "error": "Runtime RPC response exceeded the Socket.IO payload limit",
    }
    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(
        module,
        "get_sio",
        lambda: _socketio_with_call(AsyncMock(return_value=expected)),
    )

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.transcript",
        payload={"localTaskId": "codex-1"},
        timeout_seconds=30,
    )

    assert result == expected


@pytest.mark.asyncio
async def test_runtime_rpc_service_routes_to_socket_on_another_worker(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(return_value={"success": True, "workspaces": []})
    sio = _socketio_with_call(sio_call, connected=False)
    monkeypatch.setattr(module, "get_sio", lambda: sio)

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.list",
        payload={},
        timeout_seconds=30,
    )

    assert result == {"success": True, "workspaces": []}
    sio_call.assert_awaited_once()


@pytest.mark.asyncio
async def test_runtime_rpc_service_projects_runtime_device_id_back_to_logical_id(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio = _socketio_with_call(
        AsyncMock(
            return_value={
                "success": True,
                "deviceId": "runtime-device-1",
                "runtimeWorktrees": {"version": 1, "managed": True},
            }
        )
    )
    monkeypatch.setattr(module, "get_sio", lambda: sio)

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.worktrees.capabilities",
        payload={"deviceId": "device-1"},
    )

    assert result["deviceId"] == "device-1"


@pytest.mark.asyncio
async def test_runtime_rpc_service_projects_nested_worktree_device_ids(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio = _socketio_with_call(
        AsyncMock(
            return_value={
                "success": True,
                "deviceId": "runtime-device-1",
                "items": [
                    {
                        "deviceId": "runtime-device-1",
                        "worktreeId": "worktree-1",
                        "conversations": [
                            {
                                "deviceId": "runtime-device-1",
                                "taskId": "task-1",
                            }
                        ],
                    }
                ],
            }
        )
    )
    monkeypatch.setattr(module, "get_sio", lambda: sio)

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.worktrees.list",
        payload={"deviceId": "device-1"},
    )

    assert result["deviceId"] == "device-1"
    assert result["items"][0]["deviceId"] == "device-1"
    assert result["items"][0]["conversations"][0]["deviceId"] == "device-1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("socket_error_name", "expected_code", "expected_retryable"),
    [
        ("timeout", "runtime_rpc_timeout", True),
        ("disconnected", "device_disconnected", True),
        ("bad_namespace", "runtime_route_missing", False),
    ],
)
async def test_runtime_rpc_service_classifies_socket_error_retryability(
    monkeypatch,
    socket_error_name,
    expected_code,
    expected_retryable,
):
    from socketio.exceptions import BadNamespaceError, DisconnectedError
    from socketio.exceptions import TimeoutError as SocketTimeoutError

    from app.services.device import runtime_rpc_service as module

    errors = {
        "timeout": SocketTimeoutError(),
        "disconnected": DisconnectedError(),
        "bad_namespace": BadNamespaceError(),
    }
    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(side_effect=errors[socket_error_name])
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method="runtime.tasks.create",
            payload={"taskId": "task-1"},
            timeout_seconds=30,
        )

    assert exc_info.value.code == expected_code
    assert exc_info.value.retryable is expected_retryable
    assert sio_call.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("route_code", "retryable"),
    [
        ("device_not_found", False),
        ("device_offline", True),
        ("runtime_route_missing", True),
    ],
)
async def test_runtime_rpc_service_preserves_route_failures(
    monkeypatch,
    route_code,
    retryable,
):
    from app.services.device import runtime_rpc_service as module
    from app.services.device.runtime_route import RuntimeRouteError

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(
            side_effect=RuntimeRouteError(
                route_code,
                "route failed",
                retryable=retryable,
                details={"deviceId": "device-1"},
            )
        ),
    )
    get_sio = AsyncMock()
    monkeypatch.setattr(module, "get_sio", get_sio)

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method="runtime.worktrees.prepare",
            payload={"taskId": "task-1"},
        )

    assert exc_info.value.code == route_code
    assert exc_info.value.retryable is retryable
    assert exc_info.value.details == {"deviceId": "device-1"}
    get_sio.assert_not_awaited()


@pytest.mark.asyncio
async def test_runtime_rpc_service_rejects_invalid_response(monkeypatch):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(
        module,
        "get_sio",
        lambda: _socketio_with_call(AsyncMock(return_value=["not", "an", "object"])),
    )

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method="runtime.tasks.list",
            payload={},
        )

    assert exc_info.value.code == "runtime_rpc_invalid_response"


@pytest.mark.asyncio
async def test_composer_catalog_rpc_keeps_device_route_and_task_scope(monkeypatch):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    resolver = AsyncMock(return_value=_runtime_route(device_type=DeviceType.LOCAL))
    monkeypatch.setattr(module.runtime_route_resolver, "resolve", resolver)
    snapshot = {
        "taskId": "side-task",
        "workspacePath": "/side-workspace",
        "projectPluginIds": [],
        "apps": [],
        "skills": [],
        "marketplaces": [],
        "store": {"storePath": "/store", "plugins": []},
    }
    sio_call = AsyncMock(return_value=snapshot)
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    result = await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.composer.catalog.read",
        payload={"taskId": "side-task", "forceRefresh": True},
    )

    resolver.assert_awaited_once_with(user_id=7, submitted_device_id="device-1")
    request_id = sio_call.await_args.args[1]["request_id"]
    assert UUID(request_id).hex == request_id
    sio_call.assert_awaited_once_with(
        "runtime:rpc",
        {
            "method": "runtime.composer.catalog.read",
            "payload": {"taskId": "side-task", "forceRefresh": True},
            "request_id": request_id,
        },
        to="socket-1",
        namespace="/local-executor",
        timeout=35,
    )
    assert result == snapshot


@pytest.mark.asyncio
async def test_composer_catalog_rpc_respects_disabled_app_remote_control(monkeypatch):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.APP)),
    )
    sio_call = AsyncMock()
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))

    with pytest.raises(module.RuntimeRpcError) as exc_info:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="app-device",
            method="runtime.composer.catalog.read",
            payload={"taskId": "side-task"},
        )

    assert exc_info.value.code == "remote_control_disabled"
    sio_call.assert_not_awaited()


@pytest.mark.asyncio
async def test_submitted_interface_binding_uses_authenticated_actor_and_runtime_route(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(module, "_load_remote_runtime_proxy_url", lambda _: "")
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))
    config = {
        "wework_model_kind": "model-interface",
        "model_id": "upstream",
        "model_provider": "local-source",
        "api_key": "synthetic-secret",
    }
    payload = {
        "taskId": "task-1",
        "commandId": "command-1",
        "modelBinding": {"actorUserId": 99, "deviceId": "foreign"},
        "executionRequest": {"user_id": 7, "model_config": config},
    }
    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.create",
        payload=payload,
    )
    request = sio_call.await_args.args[1]
    binding = request["modelBinding"]
    assert binding == {
        "kind": "submitted_interface",
        "actorUserId": 7,
        "deviceId": "runtime-device-1",
        "taskId": "task-1",
        "commandId": "command-1",
        "modelConfig": request["payload"]["executionRequest"]["model_config"],
    }
    assert binding["modelConfig"]["api_key"] == "synthetic-secret"
    assert payload["modelBinding"]["actorUserId"] == 99


@pytest.mark.asyncio
async def test_runner_reference_does_not_acquire_submitted_interface_binding(
    monkeypatch,
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    monkeypatch.setattr(module, "_load_remote_runtime_proxy_url", lambda _: "")
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))
    await module.RuntimeRpcService().call(
        user_id=7,
        device_id="device-1",
        method="runtime.tasks.send",
        payload={
            "taskId": "task-1",
            "executionRequest": {
                "user_id": 7,
                "model_config": {
                    "model_id": "local-model:source",
                    "model_provider": "local-source",
                },
            },
        },
    )
    assert "modelBinding" not in sio_call.await_args.args[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", [None, [], "invalid"])
@pytest.mark.parametrize("field", ["executionRequest", "model_config"])
async def test_task_model_binding_rejects_non_object_execution_config(
    monkeypatch, field, invalid
):
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route()),
    )
    sio_call = AsyncMock(return_value={"accepted": True})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(sio_call))
    payload = (
        {"executionRequest": invalid}
        if field == "executionRequest"
        else {"executionRequest": {"model_config": invalid}}
    )
    with pytest.raises(module.RuntimeRpcError) as raised:
        await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method="runtime.tasks.send",
            payload=payload,
        )
    assert raised.value.code == "bad_request"
    assert field in str(raised.value)
    sio_call.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "payload_user", "stand_in_grant", "allowed"),
    [
        ("runtime.stand_in.conversation", 7, True, True),
        ("runtime.stand_in.conversation", 7, False, False),
        ("runtime.stand_in.conversation", 8, True, False),
        ("runtime.tasks.create", 7, True, False),
        ("runtime.stand_in.personal.save", 7, True, False),
    ],
)
async def test_im_stand_in_capability_cannot_control_other_users_or_methods(
    monkeypatch, method, payload_user, stand_in_grant, allowed
):
    from app.schemas.device import DeviceType
    from app.services.device import runtime_rpc_service as module

    monkeypatch.setattr(
        module.runtime_route_resolver,
        "resolve",
        AsyncMock(return_value=_runtime_route(device_type=DeviceType.APP)),
    )
    call = AsyncMock(return_value={"taskId": "stand-in-chat-7-primary"})
    monkeypatch.setattr(module, "get_sio", lambda: _socketio_with_call(call))
    if allowed:
        result = await module.RuntimeRpcService().call(
            user_id=7,
            device_id="device-1",
            method=method,
            payload={"userId": payload_user, "message": "hello"},
            allow_app_device_stand_in=stand_in_grant,
        )
        assert result["taskId"] == "stand-in-chat-7-primary"
        call.assert_awaited_once()
        request_id = call.await_args.args[1]["request_id"]
        assert UUID(request_id).hex == request_id
        assert call.await_args.args[1] == {
            "method": method,
            "payload": {"userId": payload_user, "message": "hello"},
            "appTaskAccessScope": "stand-in-conversation",
            "request_id": request_id,
        }
    else:
        with pytest.raises(module.RuntimeRpcError) as error:
            await module.RuntimeRpcService().call(
                user_id=7,
                device_id="device-1",
                method=method,
                payload={
                    "userId": payload_user,
                    "appTaskAccessScope": "stand-in-conversation",
                },
                allow_app_device_stand_in=stand_in_grant,
            )
        assert error.value.code == "remote_control_disabled"
        call.assert_not_awaited()
