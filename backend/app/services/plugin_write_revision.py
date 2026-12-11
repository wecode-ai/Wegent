"""Transaction fences on the installation shared by its authentication rows."""

import json
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from sqlalchemy import Numeric, and_, case, cast, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.models.kind import Kind
from app.services.plugin_sync_revision import _counter_value
from app.services.plugin_write_errors import PluginWriteError

MAX_REVISION = 2**63 - 1


def _json_kind_or_missing(parts: tuple[str, ...], kind: str) -> ColumnElement[bool]:
    path = "$" + "".join(f".{json.dumps(part)}" for part in parts)
    actual = func.lower(func.json_type(Kind.json[parts]))
    return or_(
        func.json_extract(Kind.json, path).is_(None),
        (
            actual.in_(("integer", "unsigned integer"))
            if kind == "integer"
            else actual == kind
        ),
    )


def _incrementable_counter(
    parts: tuple[str, ...],
) -> tuple[ColumnElement[bool], ColumnElement[Any]]:
    path = "$" + "".join(f".{json.dumps(part)}" for part in parts)
    # CASE avoids coercing malformed JSON, and DECIMAL safely checks unsigned integers.
    value = case(
        (
            func.lower(func.json_type(Kind.json[parts])).in_(
                ("integer", "unsigned integer")
            ),
            cast(func.json_extract(Kind.json, path), Numeric(20, 0)),
        ),
        else_=0,
    )
    return (
        and_(
            _json_kind_or_missing(parts, "integer"),
            value >= 0,
            value < MAX_REVISION - 1,
        ),
        value,
    )


@dataclass
class PluginWriteRevision:
    row_id: int
    user_id: int
    name: str
    revision: int


@dataclass
class PluginCreationRevision:
    state_id: int
    user_id: int
    name: str
    revision: int


def read_creation_revision(
    db: Session, user_id: int, name: str
) -> PluginCreationRevision:
    """Fence first insertion in existing sync metadata, before a parent exists."""
    from app.services.device.plugin_sync_protocol import lock_plugin_sync_state

    state = lock_plugin_sync_state(db, user_id, merge=True)
    revisions = state.json.get("spec", {}).get("creationRevisions", {})
    if not isinstance(revisions, dict):
        raise PluginWriteError("plugin_write_conflict")
    revision = revisions.get(name, 0)
    if type(revision) is not int or not 0 <= revision < MAX_REVISION - 1:
        raise PluginWriteError("plugin_write_conflict")
    return PluginCreationRevision(state.id, user_id, name, revision)


def advance_creation_revision(db: Session, expected: PluginCreationRevision) -> None:
    """Compare only this plugin's slot; unrelated creations never conflict."""
    path = f"$.spec.creationRevisions.{json.dumps(expected.name)}"
    slots = func.coalesce(
        func.json_extract(Kind.json, "$.spec.creationRevisions"), func.json_object()
    )
    document = func.json_set(Kind.json, "$.spec.creationRevisions", slots)
    revision = func.coalesce(Kind.json["spec"]["revision"].as_integer(), 0)
    updated = (
        db.query(Kind)
        .filter(
            Kind.id == expected.state_id,
            Kind.user_id == expected.user_id,
            Kind.kind == "PluginSyncState",
            Kind.namespace == "plugin-sync",
            Kind.name == "account",
            Kind.is_active.is_(True),
            _json_kind_or_missing(("spec", "creationRevisions"), "object"),
            _incrementable_counter(("spec", "creationRevisions", expected.name))[0],
            func.coalesce(
                Kind.json["spec"]["creationRevisions"][expected.name].as_integer(), 0
            )
            == expected.revision,
        )
        .update(
            {
                Kind.json: func.json_set(
                    document,
                    path,
                    expected.revision + 1,
                    "$.spec.revision",
                    revision + 1,
                )
            },
            synchronize_session=False,
        )
    )
    if updated != 1:
        raise PluginWriteError("plugin_write_conflict")
    expected.revision += 1


def remember_history_membership(db: Session, user_id: int, *names: str) -> None:
    """Retain structural changes by account and installation name until commit."""
    db.info.setdefault("plugin_history_membership_changed", {}).setdefault(
        user_id, set()
    ).update(names)


def advance_history_membership(db: Session, user_id: int, names: Iterable[str]) -> None:
    """Advance changed names after parent writes, retaining the legacy epoch."""
    from app.services.device.plugin_sync_protocol import lock_plugin_sync_state

    names = sorted(set(names))
    if not names:
        return
    state = lock_plugin_sync_state(db, user_id, merge=True)
    # Signed counters retain Rust integer types without erasing legacy E-T changes.
    epoch = _counter_value("$.spec.historyMembershipRevision")
    tracked = _counter_value("$.spec.historyMembershipTrackedRevision")
    revision = _counter_value("$.spec.revision")
    slots_path = "$.spec.historyMembershipRevisions"
    document = func.json_set(
        Kind.json,
        slots_path,
        func.coalesce(func.json_extract(Kind.json, slots_path), func.json_object()),
    )
    changes = [
        "$.spec.historyMembershipRevision",
        epoch + 1,
        "$.spec.historyMembershipTrackedRevision",
        tracked + 1,
        "$.spec.revision",
        revision + 1,
    ]
    epoch_guard, safe_epoch = _incrementable_counter(
        ("spec", "historyMembershipRevision")
    )
    tracked_guard, safe_tracked = _incrementable_counter(
        ("spec", "historyMembershipTrackedRevision")
    )
    guards = [
        epoch_guard,
        tracked_guard,
        safe_tracked <= safe_epoch,
        _json_kind_or_missing(("spec", "historyMembershipRevisions"), "object"),
    ]
    for name in names:
        path = f"{slots_path}.{json.dumps(name)}"
        current = _counter_value(path)
        changes.extend((path, current + 1))
        guards.append(
            _incrementable_counter(("spec", "historyMembershipRevisions", name))[0]
        )
    updated = (
        db.query(Kind)
        .filter(
            Kind.id == state.id,
            Kind.user_id == user_id,
            Kind.kind == "PluginSyncState",
            Kind.namespace == "plugin-sync",
            Kind.name == "account",
            Kind.is_active.is_(True),
            *guards,
        )
        .update(
            {Kind.json: func.json_set(document, *changes)},
            synchronize_session=False,
        )
    )
    if updated != 1:
        raise PluginWriteError("plugin_write_conflict")


def write_revision(document: dict) -> int:
    if not isinstance(document, dict) or not isinstance(document.get("spec", {}), dict):
        raise PluginWriteError("plugin_write_conflict")
    value = document.get("spec", {}).get("writeRevision", 0)
    if type(value) is not int or not 0 <= value < 2**63 - 1:
        raise PluginWriteError("plugin_write_conflict")
    return value


def read_plugin_revisions(
    db: Session, user_id: int, name: str
) -> dict[int, PluginWriteRevision]:
    with db.no_autoflush:
        rows = db.execute(
            select(Kind.id, Kind.json).where(
                Kind.user_id == user_id,
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.name == name,
            )
        ).all()
    return {
        row.id: PluginWriteRevision(row.id, user_id, name, write_revision(row.json))
        for row in rows
    }


def require_plugin_write_leases(db: Session, user_id: int) -> None:
    """Nested authentication helpers must inherit their caller's target scope."""
    leases = [
        lease
        for (owner, _), lease in db.info.get("plugin_write_leases", {}).items()
        if owner == user_id
    ]
    parents = db.info.get("plugin_installation_write_revisions", {}).values()
    if not leases or not any(parent.user_id == user_id for parent in parents):
        raise PluginWriteError("plugin_write_conflict")
    for lease in leases:
        lease.check()


def advance_plugin_revision(db: Session, expected: PluginWriteRevision) -> None:
    """Fence dependent writes without changing the installation's intent revision."""
    updated = (
        db.query(Kind)
        .filter(
            Kind.id == expected.row_id,
            Kind.user_id == expected.user_id,
            Kind.kind == "InstalledPlugin",
            Kind.namespace == "default",
            Kind.name == expected.name,
            func.coalesce(Kind.json["spec"]["writeRevision"].as_integer(), 0)
            == expected.revision,
        )
        .update(
            {
                Kind.json: func.json_set(
                    Kind.json, "$.spec.writeRevision", expected.revision + 1
                )
            },
            synchronize_session=False,
        )
    )
    if updated != 1:
        raise PluginWriteError("plugin_write_conflict")
    expected.revision += 1
