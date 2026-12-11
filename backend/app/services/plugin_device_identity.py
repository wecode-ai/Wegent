"""Use owned logical device identities for plugin installation state."""

from collections.abc import Callable, Collection
from datetime import datetime
from itertools import chain

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.plugin_marketplace import PluginDeviceInstallation
from app.schemas.device import DeviceCapabilitySyncResult, DeviceType
from app.services.device.identity import (
    device_kind_type,
    record_route_id,
    resolve_owned_device_alias,
    resolve_owned_persisted_device,
    unambiguous_runtime_device,
)
from app.services.device.runtime_route import (
    identity_from_device,
    resolve_runtime_route_identity,
    runtime_device_route_id,
)
from app.services.plugin_write_coordination import acquire_plugin_write_locks


def resolve_plugin_runtime_device_id(
    db: Session, *, user_id: int, device_id: str
) -> str | None:
    """Resolve an owned plugin target, including registered cloud socket aliases."""
    device_id = device_id.strip()
    devices = (
        db.query(Kind)
        .filter_by(user_id=user_id, kind="Device", namespace="default", is_active=True)
        .all()
    )
    cloud_matches = [
        device
        for device in devices
        if device_kind_type(device) == DeviceType.CLOUD
        and runtime_device_route_id(device) == device_id
    ]
    if not cloud_matches:
        identity = resolve_runtime_route_identity(
            db, user_id=user_id, submitted_device_id=device_id
        )
        return identity.logical_device_id if identity is not None else None
    resolved = unambiguous_runtime_device(devices, device_id)
    if resolved is None or resolved.id != cloud_matches[0].id:
        return None
    identity = identity_from_device(cloud_matches[0])
    if (
        identity is None
        or identity.device_type != DeviceType.CLOUD
        or identity.runtime_device_id != device_id
        or sum(
            record_route_id(device) == identity.logical_device_id for device in devices
        )
        != 1
    ):
        return None
    return identity.logical_device_id


def plugin_device_id(db: Session, user_id: int, device_id: str) -> str:
    """Resolve an app or Runtime alias without requiring an online socket."""
    device = resolve_owned_device_alias(db, user_id=user_id, device_id=device_id)
    return canonical_plugin_device_id(device, device_id)


def persisted_plugin_device_id(db: Session, user_id: int, device_id: str) -> str:
    """Resolve a scoped receipt or write target without reinterpreting its key."""
    device = resolve_owned_persisted_device(db, user_id=user_id, device_id=device_id)
    return canonical_plugin_device_id(device, device_id)


def sync_result_device_id(
    db: Session, user_id: int, result: DeviceCapabilitySyncResult
) -> str:
    """Use the server-bound target; unbound results retain request alias semantics."""
    return result._canonical_device_id or plugin_device_id(
        db, user_id, result.device_id
    )


def canonical_plugin_device_id(device: Kind | None, submitted: str) -> str:
    """Project an already owner-scoped device without another database read."""
    identity = identity_from_device(device) if device is not None else None
    if identity is None:
        return submitted.strip()
    return (
        identity.runtime_device_id
        if identity.device_type == DeviceType.APP
        else identity.logical_device_id
    )


def coalesce_plugin_device_rows(
    db: Session, rows: list[PluginDeviceInstallation]
) -> dict[tuple[int, str], PluginDeviceInstallation]:
    """Read legacy aliases as one device using its most recent reported state."""
    from app.services.plugin_device_snapshot import PluginDeviceSnapshot

    snapshot = PluginDeviceSnapshot.load(
        db, ((row.user_id, row.device_id) for row in rows)
    )
    return coalesce_plugin_device_rows_resolved(rows, snapshot.resolve_persisted)


def coalesce_plugin_device_rows_resolved(
    rows: list[PluginDeviceInstallation],
    resolve: Callable[[int, str], str],
) -> dict[tuple[int, str], PluginDeviceInstallation]:
    """Keep insertion order and the existing timestamp/canonical tie breaker."""
    selected: dict[tuple[int, str], PluginDeviceInstallation] = {}
    for row in rows:
        canonical_id = resolve(row.user_id, row.device_id)
        key = (row.installed_kind_id, canonical_id)
        previous = selected.get(key)
        if previous is None or _state_order(row, canonical_id) > _state_order(
            previous, canonical_id
        ):
            selected[key] = row
    return selected


def _state_order(row: PluginDeviceInstallation, canonical_id: str) -> tuple:
    return (
        row.last_sync_at or datetime.min,
        row.updated_at or datetime.min,
        row.device_id == canonical_id,
    )


def plugin_device_rows(
    db: Session,
    user_id: int,
    device_id: str,
    *,
    installed_ids: Collection[int] | None = None,
    persisted: bool = False,
) -> dict[int, PluginDeviceInstallation]:
    from app.services.plugin_device_snapshot import PluginDeviceSnapshot

    if installed_ids is not None and not installed_ids:
        return {}
    query = db.query(PluginDeviceInstallation).filter(
        PluginDeviceInstallation.user_id == user_id
    )
    if installed_ids is not None:
        query = query.filter(
            PluginDeviceInstallation.installed_kind_id.in_(installed_ids)
        )
    rows = query.all()
    if not rows:
        return {}
    snapshot = PluginDeviceSnapshot.load(
        db,
        chain(
            ((user_id, device_id),),
            ((row.user_id, row.device_id) for row in rows),
        ),
    )
    resolve_target = snapshot.resolve_persisted if persisted else snapshot.resolve
    canonical_id = resolve_target(user_id, device_id)
    return {
        installed_id: row
        for (installed_id, row_device_id), row in coalesce_plugin_device_rows_resolved(
            rows, snapshot.resolve_persisted
        ).items()
        if row_device_id == canonical_id
    }


def reconcile_plugin_device_rows(
    db: Session, user_id: int, *, installed_ids: list[int] | None = None
) -> None:
    """Converge legacy alias rows within the caller's write transaction.

    Keep the last reported state, including failures and retry counts. A fresh
    device acknowledgement, not the account's desired version, confirms success.
    """
    query = db.query(PluginDeviceInstallation).filter(
        PluginDeviceInstallation.user_id == user_id
    )
    if installed_ids is not None:
        query = query.filter(
            PluginDeviceInstallation.installed_kind_id.in_(installed_ids)
        )
    rows = query.all()
    scopes = sorted({row.installed_kind_id for row in rows})
    acquire_plugin_write_locks(db, ((user_id, item) for item in scopes))
    # Flush owned pending work before replacing clean identities with live rows.
    db.flush()
    rows = (
        query.filter(PluginDeviceInstallation.installed_kind_id.in_(scopes))
        .populate_existing()
        .all()
    )
    selected = coalesce_plugin_device_rows(db, rows)
    retained_ids = {row.id for row in selected.values()}
    for row in rows:
        if row.id not in retained_ids:
            db.delete(row)
    # Remove colliding aliases before assigning the unique canonical key.
    db.flush()
    for (_, canonical_id), row in selected.items():
        row.device_id = canonical_id
    db.flush()
