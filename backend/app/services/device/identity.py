# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Device identity checks and user-scoped alias resolution."""

from dataclasses import dataclass
from typing import Any

from sqlalchemy import update
from sqlalchemy.orm import Query, Session

from app.models.kind import Kind
from app.models.user import User
from app.schemas.device import DeviceType


class DeviceIdentityConflictError(ValueError):
    """An identity cannot safely identify one owned device."""


class RuntimeInstanceMismatchError(DeviceIdentityConflictError):
    """A device attempted to replace another installation's Runtime."""


RECORD_ROUTE_PREFIX = "app-record-"


def owned_device_target_id(device: dict[str, Any]) -> str | None:
    """Keep provider-owned logical targets separate from their socket aliases."""
    target = device.get("execution_target_id")
    if not target and device.get("device_type") == DeviceType.APP.value:
        record_id = device.get("id")
        target = (
            f"{RECORD_ROUTE_PREFIX}{record_id}"
            if type(record_id) is int and record_id > 0
            else device.get("socket_device_id")
        )
    target = (
        target
        or device.get("device_id")
        or device.get("deviceId")
        or device.get("socket_device_id")
        or device.get("runtime_device_id")
        or device.get("name")
        or (device.get("id") if isinstance(device.get("id"), str) else None)
    )
    return str(target).strip() if target else None


def device_kind_type(device: Kind) -> DeviceType:
    """Read the persisted device type with a stable default."""

    spec = device.json.get("spec", {}) if isinstance(device.json, dict) else {}
    raw_type = spec.get("deviceType", DeviceType.LOCAL.value)
    try:
        return DeviceType(raw_type)
    except (TypeError, ValueError):
        return DeviceType.LOCAL


def record_route_id(device: Kind) -> str:
    """Keep transport identity independent of legacy duplicate logical names."""

    if device_kind_type(device) == DeviceType.APP:
        return f"{RECORD_ROUTE_PREFIX}{device.id}"
    return device.name


def record_id_from_route(device_id: str) -> int | None:
    """Extract a persisted Device record id from an App transport route."""

    if device_id.startswith(RECORD_ROUTE_PREFIX):
        suffix = device_id.removeprefix(RECORD_ROUTE_PREFIX)
        if suffix.isascii() and suffix.isdecimal() and int(suffix) > 0:
            return int(suffix)
    return None


def device_connection_route_id(device: Kind) -> str:
    """Return the transport identity used by the device's heartbeat connection."""
    if device_kind_type(device) == DeviceType.CLOUD:
        spec = device.json.get("spec", {})
        cloud_config = spec.get("cloudConfig") or {}
        return spec.get("deviceId") or cloud_config.get("deviceId") or device.name
    return record_route_id(device)


def device_identity_ids(device: Kind) -> list[str]:
    """Return every persisted identity that refers to one device record."""

    spec = device.json.get("spec", {}) if isinstance(device.json, dict) else {}
    candidates = [
        record_route_id(device),
        str(device.name or "").strip(),
        str(spec.get("deviceId") or "").strip(),
        str(spec.get("appDeviceId") or "").strip(),
    ]
    return list(dict.fromkeys(candidate for candidate in candidates if candidate))


def _unambiguous_device(matches: list[Kind]) -> Kind | None:
    """Resolve aliases only when they identify one unambiguous device."""

    if not matches:
        return None
    if len(matches) == 1:
        return matches[0]
    app_matches = [
        device for device in matches if device_kind_type(device) == DeviceType.APP
    ]
    if len(app_matches) == 1:
        return app_matches[0]
    return None


def unambiguous_runtime_device(devices: list[Kind], route_id: str) -> Kind | None:
    """A transport address must not identify multiple owned device records."""
    matches = {
        device.id: device
        for device in devices
        if route_id in device_identity_ids(device)
        or (device.json.get("spec", {}).get("cloudConfig") or {}).get("deviceId")
        == route_id
    }
    return next(iter(matches.values())) if len(matches) == 1 else None


def resolve_device_alias(devices: list[Kind], device_id: str) -> Kind | None:
    """Apply the same installation identity rules to one owned device snapshot."""
    submitted = device_id.strip()
    if not submitted:
        return None
    record_id = record_id_from_route(submitted)
    if record_id is not None:
        matches = [
            device
            for device in devices
            if device.id == record_id and device_kind_type(device) == DeviceType.APP
        ]
    else:
        matches = [
            device for device in devices if submitted in device_identity_ids(device)
        ]
    return _unambiguous_device(matches)


def _owned_devices_query(db: Session, user_id: int) -> Query[Kind]:
    return db.query(Kind).filter_by(
        user_id=user_id,
        kind="Device",
        namespace="default",
        is_active=True,
    )


def resolve_owned_device_alias(
    db: Session,
    *,
    user_id: int,
    device_id: str,
) -> Kind | None:
    """Resolve one user-owned device from any stable identity without guessing."""

    submitted = device_id.strip()
    if not submitted:
        return None
    query = _owned_devices_query(db, user_id)
    record_id = record_id_from_route(submitted)
    if record_id is not None:
        device = query.filter_by(id=record_id).one_or_none()
        return resolve_device_alias([device] if device is not None else [], submitted)
    return resolve_device_alias(query.all(), submitted)


def owned_device_route_map(db: Session, user_id: int) -> dict[str, tuple[str, ...]]:
    """Resolve all historical aliases from one snapshot of the owner's devices."""
    matches: dict[str, list[Kind]] = {}
    for device in _owned_devices_query(db, user_id).all():
        for alias in device_identity_ids(device):
            if record_id_from_route(alias) is None:
                matches.setdefault(alias, []).append(device)
    routes: dict[str, tuple[str, ...]] = {}
    for alias, candidates in matches.items():
        device = _unambiguous_device(candidates)
        routes[alias] = tuple(
            device_connection_route_id(candidate)
            for candidate in ([device] if device is not None else candidates)
        )
    return routes


def resolve_owned_persisted_device(
    db: Session, *, user_id: int, device_id: str
) -> Kind | None:
    """Read a canonical target before interpreting legacy transport aliases."""
    submitted = device_id.strip()
    if not submitted or record_id_from_route(submitted) is not None:
        return resolve_owned_device_alias(db, user_id=user_id, device_id=submitted)
    canonical = [
        device
        for device in _owned_devices_query(db, user_id).filter_by(name=submitted).all()
        if device_kind_type(device) != DeviceType.APP
    ]
    if canonical:
        return canonical[0] if len(canonical) == 1 else None
    return resolve_owned_device_alias(db, user_id=user_id, device_id=submitted)


def active_device_connection(
    db: Session, user_id: int, route_id: str, runtime_instance_id: str | None
) -> bool:
    """Look up a connected installation by its transport route and Runtime."""
    query = _owned_devices_query(db, user_id)
    record_id = record_id_from_route(route_id)
    if record_id is not None:
        query = query.filter_by(id=record_id)
    return any(
        device_connection_route_id(device) == route_id
        and (device.json.get("spec", {}).get("runtimeInstanceId") or None)
        == (runtime_instance_id or None)
        for device in query.all()
    )


def owned_device_aliases(db: Session, *, user_id: int, device_id: str) -> set[str]:
    """Expand an address only through aliases identifying the same owned device."""

    aliases = {device_id}
    devices = _owned_devices_query(db, user_id).all()
    device = resolve_device_alias(devices, device_id)
    if device is None:
        return aliases
    for alias in device_identity_ids(device):
        resolved = resolve_device_alias(devices, alias)
        if resolved is not None and resolved.id == device.id:
            aliases.add(alias)
    return aliases


def same_owned_device(
    db: Session,
    *,
    user_id: int,
    left_device_id: str,
    right_device_id: str,
) -> bool:
    """Compare recorded addresses without merging ambiguous installations."""

    return left_device_id == right_device_id or right_device_id in owned_device_aliases(
        db, user_id=user_id, device_id=left_device_id
    )


def lock_device_owner(db: Session, user_id: int) -> None:
    """Serialize registration and deletion without a new schema constraint."""

    if db.get_bind().dialect.name == "sqlite":
        # SQLite ignores FOR UPDATE; a write reserves its database write lock.
        db.execute(
            update(User)
            .where(User.id == user_id)
            .values(id=User.id, updated_at=User.updated_at)
            .execution_options(synchronize_session=False)
        )
    else:
        db.query(User.id).filter(User.id == user_id).with_for_update().first()


def lock_online_device_for_binding(
    db: Session, user_id: int, device_id: str
) -> str | None:
    """Hold the owner lock through the caller's executor binding commit."""
    from app.core.cache import cache_manager

    lock_device_owner(db, user_id)
    devices = _owned_devices_query(db, user_id)
    record_id = record_id_from_route(device_id)
    if record_id is not None:
        devices = devices.filter_by(id=record_id)
    rows = devices.all()
    exact = [
        device for device in rows if device_connection_route_id(device) == device_id
    ]
    if len(exact) > 1:
        return None
    device = exact[0] if exact else resolve_device_alias(rows, device_id)
    if device is None:
        return None
    route_id = device_connection_route_id(device)
    online = cache_manager.get_sync_or_raise(f"device:online:{user_id}:{route_id}")
    return (
        route_id if matching_online_info(device.json.get("spec", {}), online) else None
    )


def validate_persistent_runtime_instance_id(
    device_json: dict[str, Any],
    runtime_instance_id: str | None,
    *,
    device_id: str,
) -> None:
    """Pin every registered device type to its first Runtime installation."""

    spec = device_json.get("spec", {})
    persisted = spec.get("runtimeInstanceId")
    if persisted and persisted != runtime_instance_id:
        raise RuntimeInstanceMismatchError(
            "Runtime instance ID mismatch for persistent "
            f"{spec.get('deviceType', 'local')} device {device_id}"
        )


@dataclass(frozen=True)
class RegistrationTarget:
    device: Kind | None
    name: str


def _registration_type(row: Kind) -> str:
    return device_kind_type(row).value


def _can_restore_as_app(row: Kind) -> bool:
    return _registration_type(row) in {
        DeviceType.LOCAL.value,
        DeviceType.APP.value,
        DeviceType.REMOTE.value,
    }


def _row_runtime(row: Kind) -> str | None:
    spec = row.json.get("spec", {}) if isinstance(row.json, dict) else {}
    value = str(spec.get("runtimeInstanceId") or "").strip()
    return value or None


def _row_app_device(row: Kind) -> str | None:
    spec = row.json.get("spec", {}) if isinstance(row.json, dict) else {}
    value = str(spec.get("appDeviceId") or "").strip()
    return value or None


def _runtime_matches(row: Kind, runtime: str | None) -> bool:
    return _row_runtime(row) == runtime


def _app_matches(row: Kind, app_device_id: str | None) -> bool:
    return _row_app_device(row) == app_device_id


def _best_registration_row(
    rows: list[Kind], preferred_name: str | None = None
) -> Kind | None:
    if not rows:
        return None
    named = [row for row in rows if row.name == preferred_name]
    candidates = named or rows
    active = [row for row in candidates if row.is_active]
    return min(active or candidates, key=lambda row: row.id)


def _sole_registration_row(rows: list[Kind]) -> Kind | None:
    active = [row for row in rows if row.is_active]
    if len(active) == 1:
        return active[0]
    if not active and len(rows) == 1:
        return rows[0]
    return None


def _short_identity_suffix(value: str) -> str:
    hash_value = 0xCBF29CE484222325
    for byte in value.encode("utf-8"):
        hash_value ^= byte
        hash_value = (hash_value * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return f"{hash_value:016x}"[:12]


def _truncate_chars(value: str, max_chars: int) -> str:
    return value[:max_chars]


def _unique_device_name(device_id: str, identity: str, attempt: int = 0) -> str:
    suffix = _short_identity_suffix(f"{identity}:{attempt}")
    return f"{_truncate_chars(device_id, 100 - len(suffix) - 1)}-{suffix}"


def _registration_rows_by_name(db: Session, user_id: int, name: str) -> list[Kind]:
    return (
        db.query(Kind)
        .filter_by(
            user_id=user_id,
            kind="Device",
            namespace="default",
            name=name,
        )
        .populate_existing()
        .order_by(Kind.id)
        .all()
    )


def _select_existing_registration(
    rows: list[Kind],
    preferred_name: str,
    runtime: str | None,
    app_device_id: str | None,
    device_type: str | None,
) -> Kind | None:
    if not rows:
        return None
    if device_type == DeviceType.CLOUD.value:
        exact = [
            row
            for row in rows
            if _runtime_matches(row, runtime) and _app_matches(row, app_device_id)
        ]
        return _best_registration_row(exact, preferred_name)

    def compatible(row: Kind) -> bool:
        if device_type == DeviceType.APP.value:
            return _can_restore_as_app(row)
        return _registration_type(row) != DeviceType.CLOUD.value

    exact = [
        row
        for row in rows
        if compatible(row)
        and _runtime_matches(row, runtime)
        and _app_matches(row, app_device_id)
    ]
    if exact:
        return _best_registration_row(exact, preferred_name)

    if runtime:
        same_runtime = [
            row for row in rows if compatible(row) and _runtime_matches(row, runtime)
        ]
        if same_runtime:
            return _best_registration_row(same_runtime, preferred_name)

    legacy = [row for row in rows if compatible(row) and _row_runtime(row) is None]
    return _sole_registration_row(legacy)


def find_registration_device(
    db: Session,
    user_id: int,
    device_id: str,
    runtime_instance_id: str | None,
    app_device_id: str | None = None,
    device_type: str | None = None,
) -> RegistrationTarget:
    """Resolve or allocate one owned Device record without blocking registration."""

    if device_id.startswith(RECORD_ROUTE_PREFIX):
        raise DeviceIdentityConflictError("Device ID uses a reserved routing prefix")
    lock_device_owner(db, user_id)
    runtime = (runtime_instance_id or "").strip() or None
    app_device_id = (app_device_id or "").strip() or None

    rows = _registration_rows_by_name(db, user_id, device_id)
    selected = _select_existing_registration(
        rows,
        device_id,
        runtime,
        app_device_id,
        device_type,
    )
    if selected is not None:
        return RegistrationTarget(selected, device_id)
    if not rows:
        return RegistrationTarget(None, device_id)

    identity = runtime or app_device_id or device_id
    candidate = device_id
    for attempt in range(32):
        candidate = _unique_device_name(device_id, identity, attempt)
        candidate_rows = _registration_rows_by_name(db, user_id, candidate)
        matching_rows = [
            row
            for row in candidate_rows
            if (row.json.get("spec", {}) or {}).get("deviceId") == device_id
        ]
        selected = _select_existing_registration(
            matching_rows,
            candidate,
            runtime,
            app_device_id,
            device_type,
        )
        if selected is not None:
            return RegistrationTarget(selected, candidate)
        if not candidate_rows:
            return RegistrationTarget(None, candidate)
    raise DeviceIdentityConflictError(
        "Unable to allocate a unique device registration name"
    )


def owned_active_device(db: Session, user_id: int, device_id: str) -> Kind | None:
    """Never silently select a legacy duplicate for a destructive operation."""

    query = db.query(Kind).filter_by(
        user_id=user_id,
        kind="Device",
        namespace="default",
        is_active=True,
    )
    record_id = record_id_from_route(device_id)
    if record_id is not None:
        device = query.filter_by(id=record_id).one_or_none()
        return device if device and device_kind_type(device) == DeviceType.APP else None
    devices = query.filter_by(name=device_id).limit(2).all()
    if len(devices) > 1:
        raise DeviceIdentityConflictError(
            f"Duplicate active device identity {device_id}; "
            "select a device record explicitly"
        )
    return devices[0] if devices else None


def matching_online_info(
    spec: dict[str, Any], online_info: dict[str, Any] | None
) -> dict[str, Any] | None:
    """A shared Redis key is not proof that this database Runtime is online."""

    if not online_info:
        return None
    persisted = spec.get("runtimeInstanceId")
    observed = online_info.get("runtime_instance_id")
    if spec.get("deviceType") == "app" and not persisted:
        return None
    if persisted != observed and (persisted or spec.get("deviceType") == "app"):
        return None
    return online_info
