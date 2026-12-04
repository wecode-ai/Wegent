# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exact, owner-scoped Device alias projection."""

from typing import Any

from sqlalchemy import event
from sqlalchemy.engine import Connection

from app.models.kind import Kind

ALIAS_LOOKUP_INDICES = tuple(f"ix_device_alias_lookup_{slot}" for slot in range(3))
ALIAS_MISSING_INDICES = (
    "ix_device_alias_missing_owner",
    "ix_device_alias_missing_global",
)
SQLITE_ALIAS_TABLE = "device_identity_aliases"
_SQLITE_TRIGGERS = tuple(
    f"sync_device_identity_alias_{event}" for event in ("insert", "update", "delete")
)


def device_alias_values(name: str, document: Any) -> tuple[str, str, str]:
    spec = document.get("spec") if isinstance(document, dict) else None
    spec = spec if isinstance(spec, dict) else {}
    return (
        str(name or "").strip(),
        str(spec.get("deviceId") or "").strip(),
        str(spec.get("appDeviceId") or "").strip(),
    )


def _sqlite_alias_columns() -> list[str]:
    # SQLite trim removes a set of characters. Use precisely Python's str.strip set.
    whitespace = ",".join(str(cp) for cp in range(0x3100) if chr(cp).isspace())
    # A BLOB holds a document that JSON1 cannot project with Python's semantics.
    # A TEXT spec can still need Python for older JSON1's embedded NUL handling.
    needs_python = "typeof(spec) = 'blob' OR spec GLOB ('*' || char(92) || 'u0000*')"
    columns = [
        "id INTEGER PRIMARY KEY",
        "user_id INTEGER NOT NULL",
        "name TEXT NOT NULL",
        "spec TEXT NOT NULL",
        "device_alias_legacy_app_rank BOOLEAN",
        f"device_alias_app_rank BOOLEAN AS (CASE WHEN {needs_python} THEN "
        "CASE WHEN device_alias_legacy_sig_1 IS device_alias_source_sig_1 "
        "THEN device_alias_legacy_app_rank END "
        "ELSE json_extract(spec, '$.deviceType') IS 'app' END) VIRTUAL",
        "device_alias_hash_0 BLOB AS "
        f"(CAST(NULLIF(trim(name, char({whitespace})), '') AS BLOB)) VIRTUAL",
    ]
    missing = []
    for slot, field in enumerate(("deviceId", "appDeviceId"), 1):
        path = f"'$.{field}'"
        source = f"device_alias_source_sig_{slot}"
        projected = f"device_alias_legacy_sig_{slot}"
        key = f"device_alias_legacy_hash_{slot}"
        columns.extend(
            [
                f"{projected} BLOB",
                f"{key} BLOB",
                # JSON1 preserves large numeric lexemes when extracting an entire object.
                f"{source} BLOB AS (CASE WHEN {needs_python} THEN CAST(spec AS BLOB) "
                f"WHEN json_type(spec, {path}) NOT IN ('text', 'null') "
                "THEN CAST(spec AS BLOB) END) VIRTUAL",
                f"device_alias_hash_{slot} BLOB AS (CASE "
                f"WHEN {source} IS NOT NULL THEN CASE WHEN {source} IS {projected} THEN {key} END "
                f"WHEN json_type(spec, {path}) = 'text' THEN "
                f"CAST(NULLIF(trim(json_extract(spec, {path}), char({whitespace})), '') AS BLOB) "
                "END) VIRTUAL",
            ]
        )
        missing.append(f"({source} IS NOT NULL AND {source} IS NOT {projected})")
    columns.append(
        f"device_alias_missing_legacy BOOLEAN AS ({' OR '.join(missing)}) VIRTUAL"
    )
    return columns


def _eligible_device(prefix: str) -> str:
    return (
        f"{prefix}kind = 'Device' AND {prefix}namespace = 'default' "
        f"AND {prefix}is_active IS 1"
    )


def _device_spec(prefix: str) -> str:
    document = f"{prefix}json"
    original = f"CAST({document} AS BLOB)"
    spec_type = f"json_type({document}, '$.spec')"
    spec = f"json_extract({document}, '$.spec')"
    # json_each decodes property names, including escapes. Direct paths on old
    # JSON1 miss escaped names and return the first duplicate. Python keeps the last.
    # Run this check only when mirroring a write or seeding the migration.
    return (
        f"CASE WHEN NOT json_valid({document}) THEN {original} "
        f"WHEN (SELECT count(*) FROM (SELECT 1 FROM json_each({document}) "
        f"WHERE key='spec' LIMIT 2)) <> ({spec_type} IS NOT NULL) THEN {original} "
        f"WHEN {spec_type} IS NOT 'object' THEN '{{}}' "
        f"WHEN EXISTS (SELECT 1 FROM json_each({spec}) "
        "WHERE key IN ('deviceId', 'appDeviceId', 'deviceType') GROUP BY key "
        f"HAVING count(*) > 1 OR json_type({spec}, '$.' || key) IS NULL) "
        f"THEN {original} ELSE {spec} END"
    )


def _create_sqlite_alias_triggers(connection: Connection) -> None:
    insert, update, delete = _SQLITE_TRIGGERS
    eligible = _eligible_device("NEW.")
    old_eligible = _eligible_device("OLD.")
    spec = _device_spec("NEW.")
    upsert = (
        f"INSERT INTO {SQLITE_ALIAS_TABLE} (id, user_id, name, spec) "
        f"SELECT NEW.id, NEW.user_id, NEW.name, {spec} WHERE {eligible} "
        "ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, "
        "name=excluded.name, spec=excluded.spec"
    )
    connection.exec_driver_sql(
        f"CREATE TRIGGER IF NOT EXISTS {insert} AFTER INSERT ON kinds "
        f"BEGIN DELETE FROM {SQLITE_ALIAS_TABLE} WHERE id=NEW.id "
        f"AND NOT ({eligible}); {upsert}; END"
    )
    # An old connection can still update the source. Mirror changes in its
    # transaction using only native SQLite functions. Heartbeats keep spec intact.
    connection.exec_driver_sql(
        f"CREATE TRIGGER IF NOT EXISTS {update} AFTER UPDATE OF "
        "id, user_id, name, json, kind, namespace, is_active ON kinds "
        f"WHEN ({eligible}) OR ({old_eligible}) BEGIN "
        f"DELETE FROM {SQLITE_ALIAS_TABLE} WHERE "
        f"(id=OLD.id AND NEW.id IS NOT OLD.id) OR "
        f"(id=NEW.id AND NOT ({eligible})); "
        f"{upsert} WHERE excluded.user_id IS NOT user_id "
        "OR excluded.name IS NOT name OR excluded.spec IS NOT spec; END"
    )
    connection.exec_driver_sql(
        f"CREATE TRIGGER IF NOT EXISTS {delete} AFTER DELETE ON kinds "
        f"WHEN {old_eligible} BEGIN DELETE FROM {SQLITE_ALIAS_TABLE} "
        "WHERE id=OLD.id; END"
    )


def install_sqlite_alias_projection(connection: Connection) -> None:
    with connection.begin_nested():
        connection.exec_driver_sql(
            f"CREATE TABLE IF NOT EXISTS {SQLITE_ALIAS_TABLE} "
            f"({', '.join(_sqlite_alias_columns())})"
        )
        for slot, index in enumerate(ALIAS_LOOKUP_INDICES):
            connection.exec_driver_sql(
                f"CREATE INDEX IF NOT EXISTS {index} ON {SQLITE_ALIAS_TABLE} "
                f"(user_id, device_alias_hash_{slot}, device_alias_app_rank, id)"
            )
        for index, keys in zip(
            ALIAS_MISSING_INDICES,
            (
                "user_id, device_alias_missing_legacy, id",
                "device_alias_missing_legacy, id",
            ),
            strict=True,
        ):
            connection.exec_driver_sql(
                f"CREATE INDEX IF NOT EXISTS {index} ON {SQLITE_ALIAS_TABLE} ({keys})"
            )
        connection.exec_driver_sql(
            f"INSERT INTO {SQLITE_ALIAS_TABLE} (id, user_id, name, spec) "
            f"SELECT id, user_id, name, {_device_spec('kinds.')} FROM kinds "
            f"WHERE {_eligible_device('')} ON CONFLICT(id) DO NOTHING"
        )
        _create_sqlite_alias_triggers(connection)


def remove_sqlite_alias_projection(connection: Connection) -> None:
    with connection.begin_nested():
        for trigger in _SQLITE_TRIGGERS:
            connection.exec_driver_sql(f"DROP TRIGGER IF EXISTS {trigger}")
        connection.exec_driver_sql(f"DROP TABLE IF EXISTS {SQLITE_ALIAS_TABLE}")


@event.listens_for(Kind.__table__, "after_create")
def _initialize_sqlite_alias_projection(_table, connection, **_kwargs) -> None:
    if connection.dialect.name == "sqlite":
        install_sqlite_alias_projection(connection)


@event.listens_for(Kind.__table__, "before_drop")
def _drop_sqlite_alias_projection(_table, connection, **_kwargs) -> None:
    if connection.dialect.name == "sqlite":
        remove_sqlite_alias_projection(connection)
