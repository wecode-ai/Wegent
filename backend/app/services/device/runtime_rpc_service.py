# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Typed runtime task RPC over the existing local executor Socket.IO channel."""

import asyncio
import base64
import copy
import gzip
import hashlib
import json
import logging
import time
from typing import Any, Optional
from urllib.parse import urlsplit
from uuid import uuid4

from socketio.exceptions import BadNamespaceError, DisconnectedError
from socketio.exceptions import TimeoutError as SocketTimeoutError

from app.core.socketio import get_sio
from app.db.session import get_db_session
from app.schemas.device import DeviceType
from app.services.auth import verify_task_token
from app.services.device.remote_control_policy import (
    APP_REMOTE_TASK_METHODS,
    REMOTE_CONTROL_DISABLED_MESSAGE,
    app_remote_task_access_enabled,
    remote_control_is_enabled,
)
from app.services.device.runtime_route import (
    RuntimeRouteError,
    runtime_route_resolver,
)
from app.services.device.runtime_task_create_protocol import (
    RuntimeTaskCreateProtocolError,
    negotiate_runtime_task_create_payload,
)
from app.services.user_runtime_config import user_runtime_config_service
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)

DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS = 30
MAX_RUNTIME_RPC_TIMEOUT_SECONDS = 600
SOCKET_ACK_GRACE_SECONDS = 5
RUNTIME_RPC_COMPRESSED_ENCODING = "gzip+base64+json"
RUNTIME_RPC_ENCODING_KEY = "__runtimeRpcEncoding"
RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES = 512 * 1024
RUNTIME_RPC_MAX_ENCODED_BYTES = 980_000
LOCAL_EXECUTOR_NAMESPACE = "/local-executor"
DEVICE_ID_RESPONSE_KEYS = frozenset({"deviceId", "device_id"})
RETRYABLE_RUNTIME_RPC_CODES = frozenset(
    {
        "device_disconnected",
        "runtime_rpc_timeout",
    }
)
REMOTE_RUNTIME_DEVICE_TYPES = frozenset({DeviceType.CLOUD, DeviceType.REMOTE})
RUNTIME_MODEL_CONFIG_METHODS = frozenset(
    {
        "runtime.text.generate",
        "runtime.tasks.create",
        "runtime.tasks.create_from_intent",
        "runtime.tasks.send",
        "runtime.tasks.rollback",
        "runtime.tasks.interrupt_and_send",
        "runtime.tasks.supervisor.set",
        "runtime.automations.create",
        "runtime.automations.update",
    }
)
RUNTIME_MODEL_CONFIG_KEYS = frozenset({"model_config", "modelConfig"})
APP_DEVICE_TASK_MESSAGE_METHODS = frozenset({"runtime.tasks.send"})
APP_DEVICE_TASK_READ_METHODS = frozenset(
    {"runtime.tasks.transcript", "runtime.tasks.transcript.search"}
)


def _load_remote_runtime_proxy_url(user_id: int) -> str:
    with get_db_session() as db:
        return user_runtime_config_service.get_proxy_url_for_execution(
            db,
            user_id=user_id,
        )


def _runtime_model_configs(value: Any) -> list[dict[str, Any]]:
    configs: list[dict[str, Any]] = []
    if isinstance(value, list):
        for item in value:
            configs.extend(_runtime_model_configs(item))
        return configs
    if not isinstance(value, dict):
        return configs

    for key, item in value.items():
        if key in RUNTIME_MODEL_CONFIG_KEYS and isinstance(item, dict):
            configs.append(item)
            continue
        configs.extend(_runtime_model_configs(item))
    return configs


def _uses_backend_model_gateway(model_config: dict[str, Any]) -> bool:
    headers = model_config.get("default_headers")
    base_url = model_config.get("base_url") or model_config.get("baseUrl")
    if not isinstance(headers, dict) or not isinstance(base_url, str):
        return False
    try:
        path = urlsplit(base_url).path.rstrip("/")
    except ValueError:
        return False
    return path == "/api/runtime-work/llm-responses-proxy" and any(
        str(key).lower() == "x-wegent-model-type" for key in headers
    )


def _set_runtime_proxy(model_config: dict[str, Any], proxy_url: str) -> None:
    # Cloud models already route through the backend, which owns the provider
    # connection. Device-to-backend traffic must not use the provider proxy.
    if _uses_backend_model_gateway(model_config):
        proxy_url = ""
    model_config.pop("proxy_url", None)
    model_config.pop("proxyUrl", None)
    if proxy_url:
        model_config["proxy"] = {"url": proxy_url}
    else:
        model_config.pop("proxy", None)

    runtime_config = model_config.pop("runtimeConfig", None)
    if not isinstance(runtime_config, dict):
        runtime_config = model_config.get("runtime_config")
    runtime_config = dict(runtime_config) if isinstance(runtime_config, dict) else {}
    codex_config = runtime_config.get("codex")
    codex_config = dict(codex_config) if isinstance(codex_config, dict) else {}
    codex_config["use_proxy"] = bool(proxy_url)
    codex_config["proxy_configured"] = bool(proxy_url)
    runtime_config["codex"] = codex_config
    model_config["runtime_config"] = runtime_config


async def _enforce_remote_runtime_proxy(
    *,
    user_id: int,
    device_type: DeviceType,
    method: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    if (
        device_type not in REMOTE_RUNTIME_DEVICE_TYPES
        or method not in RUNTIME_MODEL_CONFIG_METHODS
    ):
        return payload

    next_payload = copy.deepcopy(payload)
    model_configs = _runtime_model_configs(next_payload)
    if not model_configs:
        return payload

    proxy_url = await asyncio.to_thread(_load_remote_runtime_proxy_url, user_id)
    if method == "runtime.tasks.create_from_intent":
        # Target-side model compilation must apply this policy after resolving profiles.
        next_payload["creationProxyPolicy"] = {"url": proxy_url or None}
    for model_config in model_configs:
        _set_runtime_proxy(model_config, proxy_url)
    logger.info(
        "[RuntimeRpcService] Applied account proxy policy: "
        "user_id=%s method=%s configured=%s model_config_count=%s",
        user_id,
        method,
        bool(proxy_url),
        len(model_configs),
    )
    return next_payload


class RuntimeRpcError(RuntimeError):
    """Raised when a runtime task RPC cannot be dispatched or completed."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "runtime_rpc_failed",
        retryable: bool = False,
        details: Optional[dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.details = details or {}


class RuntimeRpcService:
    """Dispatch typed runtime RPC requests to one online local executor."""

    @trace_async(
        span_name="device.runtime_rpc.call",
        tracer_name="backend.device",
        extract_attributes=lambda self, **kwargs: {
            "device.user_id": str(kwargs.get("user_id", "")),
            "device.submitted_id": str(kwargs.get("device_id", "")),
            "rpc.method": str(kwargs.get("method", "")),
        },
    )
    async def call(
        self,
        *,
        user_id: int,
        device_id: str,
        method: str,
        payload: dict[str, Any],
        timeout_seconds: int = DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS,
        allow_app_device_task_messaging: bool = False,
        allow_app_device_task_reading: bool = False,
        allow_app_device_catalog_reading: bool = False,
        allow_app_device_stand_in: bool = False,
        via_control_task: bool = False,
        compiled_continuation: bool = False,
    ) -> dict[str, Any]:
        """Call `runtime:rpc` on an online local executor and return its result."""

        dispatch_started = time.perf_counter()
        normalized_timeout = self._normalize_timeout(timeout_seconds)
        try:
            route = await runtime_route_resolver.resolve(
                user_id=user_id,
                submitted_device_id=device_id,
            )
        except RuntimeRouteError as exc:
            raise RuntimeRpcError(
                str(exc),
                code=exc.code,
                retryable=exc.retryable,
                details=exc.details,
            ) from exc

        route_finished = time.perf_counter()
        app_task_messaging_allowed = (
            allow_app_device_task_messaging
            and route.device_type == DeviceType.APP
            and method in APP_DEVICE_TASK_MESSAGE_METHODS
        )
        app_task_reading_allowed = (
            allow_app_device_task_reading
            and route.device_type == DeviceType.APP
            and method in APP_DEVICE_TASK_READ_METHODS
        )
        app_catalog_reading_allowed = (
            allow_app_device_catalog_reading
            and route.device_type == DeviceType.APP
            and method == "runtime.runner.catalog"
        )
        app_stand_in_allowed = (
            allow_app_device_stand_in
            and route.device_type == DeviceType.APP
            and method == "runtime.stand_in.conversation"
            and payload.get("userId") == user_id
        )
        personal_task_access_allowed = (
            route.device_type == DeviceType.APP
            and method in APP_REMOTE_TASK_METHODS
            and app_remote_task_access_enabled(route.online_info)
        )
        if (
            not remote_control_is_enabled(route.device_type)
            and not app_task_messaging_allowed
            and not app_task_reading_allowed
            and not app_catalog_reading_allowed
            and not app_stand_in_allowed
            and not personal_task_access_allowed
        ):
            raise RuntimeRpcError(
                REMOTE_CONTROL_DISABLED_MESSAGE,
                code="remote_control_disabled",
                retryable=False,
                details={"deviceId": route.logical_device_id},
            )

        if method in {"runtime.tasks.create", "runtime.tasks.create_from_intent"}:
            try:
                payload = negotiate_runtime_task_create_payload(
                    payload,
                    route.online_info.get("runtime_features"),
                    require_intent_compilation=(
                        method == "runtime.tasks.create_from_intent"
                    ),
                )
            except RuntimeTaskCreateProtocolError as exc:
                raise RuntimeRpcError(
                    str(exc),
                    code="unsupported_runtime_task_create_features",
                    retryable=False,
                    details={
                        "deviceId": route.logical_device_id,
                        "features": list(exc.features),
                    },
                ) from exc

        try:
            payload = await _enforce_remote_runtime_proxy(
                user_id=user_id,
                device_type=route.device_type,
                method=method,
                payload=payload,
            )
        except Exception as exc:
            logger.exception(
                "[RuntimeRpcService] Failed to resolve account proxy policy: "
                "user_id=%s logical_device_id=%s method=%s",
                user_id,
                route.logical_device_id,
                method,
            )
            raise RuntimeRpcError(
                "Failed to resolve cloud device proxy configuration",
                code="runtime_proxy_config_failed",
                retryable=False,
                details={"deviceId": route.logical_device_id},
            ) from exc

        sio = get_sio()
        request = {"method": method, "payload": payload}
        if method in {
            "runtime.tasks.create",
            "runtime.tasks.send",
            "runtime.tasks.rollback",
            "runtime.tasks.interrupt_and_send",
        }:
            execution = payload.get("executionRequest", {})
            if not isinstance(execution, dict):
                raise RuntimeRpcError(
                    "executionRequest must be an object", code="bad_request"
                )
            config = execution.get("model_config", {})
            if not isinstance(config, dict):
                raise RuntimeRpcError(
                    "model_config must be an object", code="bad_request"
                )
            if config.get("wework_model_kind") == "model-interface":
                payload = copy.deepcopy(payload)
                task_id = payload.get("taskId") or payload.get("task_id")
                if not task_id:
                    address = payload.get("address", {})
                    if not isinstance(address, dict):
                        raise RuntimeRpcError(
                            "address must be an object", code="bad_request"
                        )
                    task_id = address.get("taskId") or address.get("task_id")
                if not task_id and method == "runtime.tasks.create":
                    task_id = f"remote-task-{uuid4()}"
                    payload["taskId"] = task_id
                client_command_id = payload.get("commandId")
                command_id = client_command_id or f"remote-command-{uuid4()}"
                payload["commandId"] = command_id
                request = {
                    "method": method,
                    "payload": payload,
                    "modelBinding": {
                        "kind": "submitted_interface",
                        "actorUserId": user_id,
                        "deviceId": route.runtime_device_id,
                        "taskId": task_id,
                        "commandId": command_id,
                        "generatedCommandId": not client_command_id,
                        "modelConfig": copy.deepcopy(config),
                    },
                }
        if app_task_messaging_allowed or app_task_reading_allowed:
            request["appTaskAccessScope"] = "project-session"
        elif app_stand_in_allowed:
            request["appTaskAccessScope"] = "stand-in-conversation"
        if method in {"runtime.tasks.create", "runtime.tasks.create_from_intent"}:
            execution = payload.get("executionRequest")
            token = execution.get("auth_token") if isinstance(execution, dict) else None
            identity = (
                verify_task_token(token) if isinstance(token, str) and token else None
            )
            if (
                identity is not None
                and identity.user_id == user_id
                and identity.personal_runtime_control
                and not identity.project_group_execution
            ):
                request["personalRuntimeControl"] = True
                request["personalRuntimeContinuationUserId"] = user_id
        if method == "runtime.tasks.send" and via_control_task:
            # Keep the authenticated control origin outside client-supplied payloads.
            request["personalRuntimeControl"] = True
            request["personalRuntimeContinuationUserId"] = user_id
        if compiled_continuation and method in {
            "runtime.tasks.send",
            "runtime.tasks.interrupt_and_send",
        }:
            request["compiledContinuation"] = {
                "actorUserId": user_id,
                "taskId": payload["taskId"],
            }
        request_id = uuid4().hex
        request["request_id"] = request_id
        socket_ref = hashlib.sha256(route.socket_id.encode()).hexdigest()[:12]
        started_at = time.perf_counter()
        logger.info(
            "[RuntimeRpcService] Sending runtime RPC: user_id=%s "
            "logical_device_id=%s runtime_device_id=%s method=%s "
            "request_id=%s socket_ref=%s timeout_seconds=%s payload_keys=%s "
            "pre_dispatch_ms=%d route_ms=%d post_route_ms=%d",
            user_id,
            route.logical_device_id,
            route.runtime_device_id,
            method,
            request_id,
            socket_ref,
            normalized_timeout + SOCKET_ACK_GRACE_SECONDS,
            sorted(payload.keys()),
            (started_at - dispatch_started) * 1000,
            (route_finished - dispatch_started) * 1000,
            (started_at - route_finished) * 1000,
        )
        try:
            result = await sio.call(
                "runtime:rpc",
                request,
                to=route.socket_id,
                namespace=LOCAL_EXECUTOR_NAMESPACE,
                timeout=normalized_timeout + SOCKET_ACK_GRACE_SECONDS,
            )
        except Exception as exc:
            elapsed_ms = int((time.perf_counter() - started_at) * 1000)
            logger.warning(
                "[RuntimeRpcService] Runtime RPC failed: user_id=%s "
                "logical_device_id=%s runtime_device_id=%s method=%s "
                "request_id=%s socket_ref=%s elapsed_ms=%s error_type=%s",
                user_id,
                route.logical_device_id,
                route.runtime_device_id,
                method,
                request_id,
                socket_ref,
                elapsed_ms,
                exc.__class__.__name__,
            )
            code, message = self._classify_rpc_error(
                exc,
                device_id=route.logical_device_id,
                method=method,
                timeout_seconds=normalized_timeout + SOCKET_ACK_GRACE_SECONDS,
            )
            raise RuntimeRpcError(
                message,
                code=code,
                retryable=code in RETRYABLE_RUNTIME_RPC_CODES,
                details={"deviceId": route.logical_device_id},
            ) from exc

        try:
            result = self._decode_response(result, method=method)
        except RuntimeRpcError:
            raise
        if not isinstance(result, dict):
            raise RuntimeRpcError(
                "Runtime RPC returned an invalid response",
                code="runtime_rpc_invalid_response",
                details={"deviceId": route.logical_device_id},
            )
        result = self._project_response_device_ids(
            result,
            method=method,
            logical_device_id=route.logical_device_id,
            runtime_device_id=(
                route.app_device_id or route.runtime_device_id
                if route.device_type == DeviceType.APP
                else route.runtime_device_id
            ),
        )
        elapsed_ms = int((time.perf_counter() - started_at) * 1000)
        logger.info(
            "[RuntimeRpcService] Runtime RPC completed: user_id=%s "
            "logical_device_id=%s runtime_device_id=%s method=%s "
            "request_id=%s socket_ref=%s elapsed_ms=%s result_keys=%s",
            user_id,
            route.logical_device_id,
            route.runtime_device_id,
            method,
            request_id,
            socket_ref,
            elapsed_ms,
            sorted(result.keys()),
        )
        return result

    @classmethod
    def _project_response_device_ids(
        cls,
        result: dict[str, Any],
        *,
        method: str,
        logical_device_id: str,
        runtime_device_id: str,
    ) -> dict[str, Any]:
        """Keep external Runtime responses on the stable logical device identity."""

        projected = dict(result)
        for key in DEVICE_ID_RESPONSE_KEYS:
            if projected.get(key) == runtime_device_id:
                projected[key] = logical_device_id

        if not (
            method.startswith("runtime.worktrees.")
            or method == "runtime.archived_conversations.list"
        ):
            return projected

        return cls._project_nested_device_ids(
            projected,
            logical_device_id=logical_device_id,
            runtime_device_id=runtime_device_id,
        )

    @classmethod
    def _project_nested_device_ids(
        cls,
        value: Any,
        *,
        logical_device_id: str,
        runtime_device_id: str,
    ) -> Any:
        if isinstance(value, list):
            return [
                cls._project_nested_device_ids(
                    item,
                    logical_device_id=logical_device_id,
                    runtime_device_id=runtime_device_id,
                )
                for item in value
            ]
        if not isinstance(value, dict):
            return value

        projected: dict[str, Any] = {}
        for key, item in value.items():
            if key in DEVICE_ID_RESPONSE_KEYS and item == runtime_device_id:
                projected[key] = logical_device_id
                continue
            projected[key] = cls._project_nested_device_ids(
                item,
                logical_device_id=logical_device_id,
                runtime_device_id=runtime_device_id,
            )
        return projected

    @staticmethod
    def _decode_response(result: Any, *, method: str) -> Any:
        if not (
            isinstance(result, dict)
            and result.get(RUNTIME_RPC_ENCODING_KEY) == RUNTIME_RPC_COMPRESSED_ENCODING
        ):
            return result

        payload = result.get("payload")
        if not isinstance(payload, str):
            raise RuntimeRpcError(
                "Runtime RPC returned an invalid compressed payload",
                code="runtime_rpc_invalid_response",
            )

        try:
            compressed = base64.b64decode(payload.encode("ascii"), validate=True)
            decoded = gzip.decompress(compressed)
            response = json.loads(decoded.decode("utf-8"))
        except Exception as exc:
            raise RuntimeRpcError(
                "Runtime RPC returned an unreadable payload",
                code="runtime_rpc_invalid_response",
            ) from exc

        logger.info(
            "[RuntimeRpcService] Runtime RPC response decompressed: method=%s raw_bytes=%s compressed_bytes=%s encoded_bytes=%s",
            method,
            len(decoded),
            len(compressed),
            len(payload),
        )
        return response

    @staticmethod
    def _normalize_timeout(timeout_seconds: Any) -> int:
        try:
            parsed = int(timeout_seconds)
        except (TypeError, ValueError):
            parsed = DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS
        if parsed <= 0:
            return DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS
        return min(parsed, MAX_RUNTIME_RPC_TIMEOUT_SECONDS)

    @staticmethod
    def _classify_rpc_error(
        exc: Exception,
        *,
        device_id: str,
        method: str,
        timeout_seconds: int,
    ) -> tuple[str, str]:
        if isinstance(exc, SocketTimeoutError):
            return (
                "runtime_rpc_timeout",
                f"Runtime RPC '{method}' timed out after {timeout_seconds} seconds "
                f"waiting for device '{device_id}'.",
            )
        if isinstance(exc, DisconnectedError):
            return (
                "device_disconnected",
                f"Runtime RPC '{method}' failed because device '{device_id}' "
                "disconnected before acknowledging the request.",
            )
        if isinstance(exc, BadNamespaceError):
            return (
                "runtime_route_missing",
                f"Runtime RPC '{method}' failed because the local executor is not "
                f"connected to /local-executor for device '{device_id}'.",
            )
        detail = str(exc).strip() or exc.__class__.__name__
        return "runtime_rpc_failed", f"Runtime RPC '{method}' failed: {detail}"


runtime_rpc_service = RuntimeRpcService()


def encode_runtime_rpc_response(
    response: dict[str, Any],
    *,
    method: str,
) -> dict[str, Any]:
    """Compress a large browser-facing Runtime RPC result for Socket.IO."""

    raw = json.dumps(
        response,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    if len(raw) <= RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES:
        return response

    compressed = gzip.compress(raw)
    encoded = base64.b64encode(compressed).decode("ascii")
    envelope: dict[str, Any] = {
        RUNTIME_RPC_ENCODING_KEY: RUNTIME_RPC_COMPRESSED_ENCODING,
        "payload": encoded,
        "rawBytes": len(raw),
        "compressedBytes": len(compressed),
    }
    envelope_bytes = len(json.dumps(envelope, separators=(",", ":")).encode("utf-8"))
    if envelope_bytes > RUNTIME_RPC_MAX_ENCODED_BYTES:
        raise RuntimeRpcError(
            "Runtime RPC response exceeded the Socket.IO payload limit",
            code="runtime_rpc_response_too_large",
        )

    logger.info(
        "[RuntimeRpcService] Runtime RPC response compressed for Wework: "
        "method=%s raw_bytes=%s compressed_bytes=%s encoded_bytes=%s",
        method,
        len(raw),
        len(compressed),
        envelope_bytes,
    )
    return envelope
