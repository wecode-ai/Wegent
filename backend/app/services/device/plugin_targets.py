# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Project server-managed cloud built-ins onto owned cloud devices."""

from collections.abc import Iterable

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.schemas.device import DeviceType
from app.services.device.identity import device_kind_type


def is_builtin_cloud_install(installed: Kind) -> bool:
    """Read the server-owned delivery marker without matching display names."""
    spec = (installed.json or {}).get("spec") or {}
    source_payload = spec.get("sourcePayload") or {}
    return source_payload.get("builtinCloud") is True


def builtin_cloud_target_ids(
    db: Session, *, user_id: int, device_ids: Iterable[str]
) -> set[str]:
    """Read canonical device names through the existing resource-name index.

    Alias resolution belongs to the owning Runtime-route boundary. Callers
    which already resolved an alias pass its device type to the projection.
    """
    submitted = {device_id.strip() for device_id in device_ids if device_id.strip()}
    if not submitted:
        return set()
    devices = (
        db.query(Kind)
        .filter(
            Kind.name.in_(submitted),
            Kind.user_id == user_id,
            Kind.kind == "Device",
            Kind.namespace == "default",
            Kind.is_active.is_(True),
        )
        .all()
    )
    return {
        device.name
        for device in devices
        if device_kind_type(device) in {DeviceType.CLOUD, DeviceType.REMOTE}
    }


def project_plugin_installs(
    db: Session,
    *,
    user_id: int,
    device_id: str | None,
    installed_rows: list[Kind],
    device_type: DeviceType | None = None,
) -> list[Kind]:
    """Keep ordinary plugins unchanged and resolve cloud delivery once per batch."""
    if not any(is_builtin_cloud_install(row) for row in installed_rows):
        return installed_rows
    if device_type is not None:
        if device_type in {DeviceType.CLOUD, DeviceType.REMOTE}:
            return installed_rows
        return [row for row in installed_rows if not is_builtin_cloud_install(row)]
    if device_id and builtin_cloud_target_ids(
        db, user_id=user_id, device_ids=[device_id]
    ):
        return installed_rows
    return [row for row in installed_rows if not is_builtin_cloud_install(row)]
