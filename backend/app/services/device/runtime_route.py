# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Resolve an owned logical device identity to its current Runtime socket."""

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.schemas.device import DeviceType
from app.services.device.identity import (
    device_kind_type,
    record_route_id,
    resolve_owned_device_alias,
)
from app.services.device.plugin_sync_io import run_plugin_sync_db
from app.services.device_service import device_service
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)


class RuntimeRouteError(RuntimeError):
    """Stable failure raised while resolving a device Runtime route."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.details = details or {}


@dataclass(frozen=True)
class RuntimeRouteIdentity:
    """Database-owned mapping between logical and Runtime device identities."""

    logical_device_id: str
    runtime_device_id: str
    runtime_instance_id: str | None
    device_type: DeviceType
    app_device_id: str | None = None


@dataclass(frozen=True)
class RuntimeRoute:
    """One currently online Runtime route."""

    logical_device_id: str
    runtime_device_id: str
    runtime_instance_id: str | None
    device_type: DeviceType
    socket_id: str
    online_info: dict[str, Any]
    app_device_id: str | None = None


def _device_spec(device: Kind) -> dict[str, Any]:
    return device.json.get("spec", {}) if isinstance(device.json, dict) else {}


def runtime_device_route_id(device: Kind) -> str:
    """Return the canonical execution identity persisted on queue rows.

    App installations share one logical ``deviceId``, so only the record route
    identifies a single Wework desktop; every other type keeps its logical id.
    """

    if device_kind_type(device) == DeviceType.APP:
        return record_route_id(device)
    spec = _device_spec(device)
    cloud_config = spec.get("cloudConfig")
    if not isinstance(cloud_config, dict):
        cloud_config = {}
    return str(
        spec.get("deviceId") or cloud_config.get("deviceId") or device.name or ""
    ).strip()


def _runtime_instance_id(device: Kind) -> str | None:
    value = str(_device_spec(device).get("runtimeInstanceId") or "").strip()
    return value or None


def _app_device_id(device: Kind) -> str | None:
    value = str(_device_spec(device).get("appDeviceId") or "").strip()
    return value or None


def identity_from_device(device: Kind) -> RuntimeRouteIdentity | None:
    runtime_device_id = runtime_device_route_id(device)
    if not runtime_device_id:
        return None
    device_type = device_kind_type(device)
    return RuntimeRouteIdentity(
        logical_device_id=(
            record_route_id(device) if device_type == DeviceType.APP else device.name
        ),
        runtime_device_id=runtime_device_id,
        runtime_instance_id=_runtime_instance_id(device),
        device_type=device_type,
        app_device_id=_app_device_id(device),
    )


def resolve_runtime_route_identity(
    db: Session,
    *,
    user_id: int,
    submitted_device_id: str,
) -> RuntimeRouteIdentity | None:
    """Resolve a record route or legacy alias within one user's active devices."""

    device = resolve_owned_device_alias(
        db,
        user_id=user_id,
        device_id=submitted_device_id,
    )
    return identity_from_device(device) if device is not None else None


def normalize_execution_device_id(
    db: Session,
    *,
    user_id: int,
    submitted_device_id: str,
) -> str | None:
    """Return the canonical Runtime route for a submitted execution target."""

    identity = resolve_runtime_route_identity(
        db,
        user_id=user_id,
        submitted_device_id=submitted_device_id,
    )
    return identity.runtime_device_id if identity is not None else None


class RuntimeRouteResolver:
    """Resolve current Runtime sockets without trusting client-side route IDs."""

    def __init__(
        self,
        session_factory: Callable[[], Session] | None = None,
    ) -> None:
        self._configured_session_factory = session_factory

    def _session_factory(self) -> Session:
        if self._configured_session_factory is not None:
            return self._configured_session_factory()
        from app.db.session import SessionLocal

        return SessionLocal()

    def _resolve_identity(
        self,
        user_id: int,
        submitted_device_id: str,
    ) -> RuntimeRouteIdentity | None:
        with self._session_factory() as db:
            return resolve_runtime_route_identity(
                db,
                user_id=user_id,
                submitted_device_id=submitted_device_id,
            )

    @trace_async(
        span_name="device.runtime_route.resolve",
        tracer_name="backend.device",
        extract_attributes=lambda self, **kwargs: {
            "device.user_id": str(kwargs.get("user_id", "")),
            "device.submitted_id": str(kwargs.get("submitted_device_id", "")),
        },
    )
    async def resolve(
        self,
        *,
        user_id: int,
        submitted_device_id: str,
    ) -> RuntimeRoute:
        """Resolve and validate one owned, online Runtime route."""

        queued_at = time.perf_counter()
        worker_times: tuple[float | None, float | None] = (None, None)

        def load_identity() -> RuntimeRouteIdentity | None:
            nonlocal worker_times
            started = time.perf_counter()
            worker_times = (started, None)
            try:
                return self._resolve_identity(user_id, submitted_device_id)
            finally:
                worker_times = (started, time.perf_counter())

        try:
            identity = await run_plugin_sync_db(load_identity)
        finally:
            worker_started, worker_finished = worker_times
            resumed = time.perf_counter()
            if resumed - queued_at >= 0.25:
                logger.info(
                    "[RuntimeRoute] Slow identity lookup: user_id=%s device_id=%s "
                    "queue_wait_ms=%d database_ms=%d resume_ms=%d worker_completed=%s",
                    user_id,
                    submitted_device_id,
                    ((worker_started or resumed) - queued_at) * 1000,
                    ((worker_finished or resumed) - (worker_started or resumed)) * 1000,
                    (resumed - worker_finished) * 1000 if worker_finished else 0,
                    worker_finished is not None,
                )
        if identity is None:
            raise RuntimeRouteError(
                "device_not_found",
                "Device not found, access denied, or ambiguous historical identity; "
                "select a specific device",
                details={"deviceId": submitted_device_id},
            )

        online_started = time.perf_counter()
        try:
            online_info = await device_service.get_device_online_info(
                user_id,
                identity.runtime_device_id,
            )
        finally:
            elapsed = time.perf_counter() - online_started
            if elapsed >= 0.25:
                logger.info(
                    "[RuntimeRoute] Slow online lookup: user_id=%s device_id=%s "
                    "elapsed_ms=%d",
                    user_id,
                    identity.runtime_device_id,
                    elapsed * 1000,
                )
        if not isinstance(online_info, dict):
            raise RuntimeRouteError(
                "device_offline",
                f"Device '{identity.logical_device_id}' is offline",
                retryable=True,
                details={"deviceId": identity.logical_device_id},
            )

        socket_id = online_info.get("socket_id")
        if not isinstance(socket_id, str) or not socket_id.strip():
            raise RuntimeRouteError(
                "runtime_route_missing",
                f"Device '{identity.logical_device_id}' has no current Runtime socket",
                retryable=True,
                details={"deviceId": identity.logical_device_id},
            )

        reported_instance_id = str(online_info.get("runtime_instance_id") or "").strip()
        if identity.runtime_instance_id and (
            not reported_instance_id
            or reported_instance_id != identity.runtime_instance_id
        ):
            raise RuntimeRouteError(
                "runtime_route_missing",
                f"Device '{identity.logical_device_id}' reported a stale Runtime route",
                retryable=True,
                details={"deviceId": identity.logical_device_id},
            )

        return RuntimeRoute(
            logical_device_id=identity.logical_device_id,
            runtime_device_id=identity.runtime_device_id,
            runtime_instance_id=identity.runtime_instance_id,
            device_type=identity.device_type,
            socket_id=socket_id.strip(),
            online_info=online_info,
            app_device_id=identity.app_device_id,
        )


runtime_route_resolver = RuntimeRouteResolver()
