# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Bounded alias lookup and resumable repair of the deployment's projection."""

import asyncio
import hashlib
import logging
from collections.abc import Iterator
from contextlib import asynccontextmanager, contextmanager, suppress

from fastapi import HTTPException
from sqlalchemy import (
    column,
    inspect,
    literal_column,
    select,
    table,
    text,
    true,
    update,
)
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnClause
from sqlalchemy.sql.selectable import TableClause, TextualSelect

from app.models.device_identity_alias import (
    ALIAS_LOOKUP_INDICES,
    ALIAS_MISSING_INDICES,
    SQLITE_ALIAS_TABLE,
    device_alias_values,
)
from app.models.kind import Kind

logger = logging.getLogger(__name__)
_BATCH_SIZE = 100


def _alias_table_for(name: str, *extra: ColumnClause) -> TableClause:
    return table(
        name,
        column("id"),
        column("user_id"),
        column("device_alias_app_rank"),
        column("device_alias_missing_legacy"),
        *(column(f"device_alias_hash_{slot}") for slot in range(3)),
        *extra,
        *(
            column(f"device_alias_{field}_{slot}")
            for slot in (1, 2)
            for field in ("source_sig", "legacy_sig", "legacy_hash")
        ),
    )


_MYSQL_ALIAS = _alias_table_for("kinds")
_SQLITE_ALIAS = _alias_table_for(
    SQLITE_ALIAS_TABLE, column("device_alias_legacy_app_rank")
)


def _alias_table(db: Session) -> TableClause:
    return _MYSQL_ALIAS if db.get_bind().dialect.name == "mysql" else _SQLITE_ALIAS


@contextmanager
def _alias_projection_read() -> Iterator[None]:
    try:
        yield
    except DBAPIError as exc:
        error_args = getattr(exc.orig, "args", ())
        code = error_args[0] if error_args else None
        detail = str(error_args[1]) if len(error_args) > 1 else ""
        sqlite_missing = getattr(
            exc.orig, "sqlite_errorname", None
        ) == "SQLITE_ERROR" and (
            f"no such table: {SQLITE_ALIAS_TABLE}" in str(exc.orig)
            or f"no such column: {SQLITE_ALIAS_TABLE}.device_alias_" in str(exc.orig)
            or "no such index: ix_device_alias_" in str(exc.orig)
        )
        if sqlite_missing or (
            (code == 1054 and "device_alias_" in detail)
            or (code == 1176 and "ix_device_alias_" in detail)
        ):
            # The deployment may still be applying the guarded migration steps.
            # Refuse this lookup until its indexes exist without scanning kinds.
            raise HTTPException(
                503, "Device aliases are being indexed; retry shortly"
            ) from exc
        raise


def _sqlite_index_ids(index: str, tail: str, **params: int | bytes) -> TextualSelect:
    # ANALYZE can otherwise select a full scan for an owner with few devices
    # when every stored row is ready. Require the appropriate bounded probe.
    return (
        text(f"SELECT id FROM {SQLITE_ALIAS_TABLE} INDEXED BY {index} {tail}")
        .bindparams(**params)
        .columns(column("id"))
    )


def require_alias_projection(db: Session, owner_id: int) -> None:
    aliases = _alias_table(db)
    query = (
        select(aliases.c.id)
        .where(
            aliases.c.user_id == owner_id,
            aliases.c.device_alias_missing_legacy == true(),
        )
        .limit(1)
        .with_hint(aliases, "FORCE INDEX (ix_device_alias_missing_owner)", "mysql")
    )
    if aliases is _SQLITE_ALIAS:
        query = _sqlite_index_ids(
            "ix_device_alias_missing_owner",
            "WHERE user_id = :owner_id AND device_alias_missing_legacy = 1 LIMIT 1",
            owner_id=owner_id,
        )
    with _alias_projection_read():
        ready = db.scalar(query) is None
    if not ready:
        # Unknown historical values could change the result of duplicate arbitration.
        raise HTTPException(503, "Device aliases are being indexed; retry shortly")


def _resolve_indexed_record_id(
    db: Session, owner_id: int, alias: str, key: bytes
) -> int | None:
    aliases = _alias_table(db)
    for app_rank in (True, False):
        resolved = None
        for slot, index in enumerate(ALIAS_LOOKUP_INDICES):
            # A slot contributes at most one row per device. Two distinct
            # exact candidates already establish ambiguity for this rank.
            hit_ids = (
                select(aliases.c.id)
                .where(
                    aliases.c.user_id == owner_id,
                    aliases.c[f"device_alias_hash_{slot}"] == key,
                    aliases.c.device_alias_app_rank == app_rank,
                )
                .order_by(aliases.c.id)
                .limit(2)
                .with_hint(aliases, f"FORCE INDEX ({index})", "mysql")
            )
            if aliases is _SQLITE_ALIAS:
                hit_ids = _sqlite_index_ids(
                    index,
                    f"WHERE user_id = :owner_id AND device_alias_hash_{slot} = :key "
                    "AND device_alias_app_rank = :app_rank ORDER BY id LIMIT 2",
                    owner_id=owner_id,
                    key=key,
                    app_rank=int(app_rank),
                )
            hits = hit_ids.subquery()
            candidates = db.execute(
                select(Kind.id, Kind.name, Kind.json).join(hits, hits.c.id == Kind.id)
            )
            for record_id, name, document in candidates:
                if device_alias_values(name, document)[slot] != alias:
                    # Never accept a digest collision or an inconsistent projection.
                    raise HTTPException(503, "Device alias projection is inconsistent")
                if resolved is not None and resolved != record_id:
                    return None
                resolved = record_id
        if resolved is not None:
            return resolved
    return None


def _alias_key(db: Session, value: str) -> bytes:
    raw = value.encode("utf-8")
    return (
        hashlib.sha256(raw).digest() if db.get_bind().dialect.name == "mysql" else raw
    )


def resolve_projected_record_id(db: Session, owner_id: int, alias: str) -> int | None:
    if not alias:
        return None
    with _alias_projection_read():
        return _resolve_indexed_record_id(db, owner_id, alias, _alias_key(db, alias))


def backfill_alias_batch(db: Session) -> bool:
    """Repair one indexed batch in the caller's transaction."""
    aliases = _alias_table(db)
    ids = (
        select(aliases.c.id)
        .where(aliases.c.device_alias_missing_legacy == true())
        .order_by(aliases.c.id)
        .limit(_BATCH_SIZE)
        .with_hint(aliases, "FORCE INDEX (ix_device_alias_missing_global)", "mysql")
    )
    if aliases is _SQLITE_ALIAS:
        ids = _sqlite_index_ids(
            "ix_device_alias_missing_global",
            "WHERE device_alias_missing_legacy = 1 ORDER BY id LIMIT :batch_size",
            batch_size=_BATCH_SIZE,
        )
    candidates = ids.subquery()
    source = (
        aliases.join(Kind.__table__, Kind.id == aliases.c.id)
        if aliases is _SQLITE_ALIAS
        else Kind.__table__
    )
    # Lock MySQL source rows while deriving exact aliases; the guarded SQLite
    # update checks that the mirror still matches the row we read.
    rows = db.execute(
        select(
            Kind.id,
            Kind.name,
            Kind.json,
            literal_column(f"{aliases.name}.device_alias_source_sig_1"),
            literal_column(f"{aliases.name}.device_alias_source_sig_2"),
        )
        .select_from(source)
        .join(candidates, Kind.id == candidates.c.id)
        .order_by(Kind.id)
        .with_for_update()
    ).all()
    for record_id, name, document, signature1, signature2 in rows:
        values = {}
        normalized = device_alias_values(name, document)
        if aliases is _SQLITE_ALIAS:
            spec = document.get("spec") if isinstance(document, dict) else None
            values["device_alias_legacy_app_rank"] = (
                isinstance(spec, dict) and spec.get("deviceType") == "app"
            )
        for slot, signature in enumerate((signature1, signature2), 1):
            value = normalized[slot]
            values[f"device_alias_legacy_sig_{slot}"] = signature
            values[f"device_alias_legacy_hash_{slot}"] = (
                _alias_key(db, value) if signature is not None and value else None
            )
        db.execute(
            update(aliases)
            .where(
                aliases.c.id == record_id,
                aliases.c.device_alias_source_sig_1.is_not_distinct_from(signature1),
                aliases.c.device_alias_source_sig_2.is_not_distinct_from(signature2),
            )
            .values(values)
        )
    return bool(rows)


def _backfill_step() -> bool:
    from app.db.session import SessionLocal

    with SessionLocal.begin() as db:
        return backfill_alias_batch(db)


@asynccontextmanager
async def device_alias_backfill_lifespan():
    from app.db.session import engine

    def schema_ready() -> bool:
        aliases = "kinds" if engine.dialect.name == "mysql" else SQLITE_ALIAS_TABLE
        installed = {index["name"] for index in inspect(engine).get_indexes(aliases)}
        return set((*ALIAS_LOOKUP_INDICES, *ALIAS_MISSING_INDICES)) <= installed

    async def run() -> None:
        while True:
            try:
                if await asyncio.to_thread(schema_ready):
                    while await asyncio.to_thread(_backfill_step):
                        await asyncio.sleep(0)
            except Exception:
                logger.exception("Device alias backfill did not complete")
            await asyncio.sleep(30)

    worker = asyncio.create_task(run())
    try:
        yield
    finally:
        worker.cancel()
        with suppress(asyncio.CancelledError):
            await worker
