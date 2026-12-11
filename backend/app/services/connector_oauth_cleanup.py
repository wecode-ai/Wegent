# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Bounded retirement and cleanup of obsolete dynamic OAuth registrations."""

from datetime import timedelta

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.system_config import SystemConfig
from app.services.connector_apps import (
    CONNECTOR_APP_KIND,
    CONNECTOR_APP_NAMESPACE,
    CONNECTOR_APP_USER_ID,
)
from app.services.connector_oauth_registrations import REGISTRATION_KIND
from app.services.connector_refresh_lease import REFRESH_LEASE_SECONDS

CURSOR_KEY = "connector_oauth_registration_cleanup"
BATCH_SIZE = 100


def _registrations(db: Session, *, active: bool):
    return db.query(Kind).filter(
        Kind.user_id == CONNECTOR_APP_USER_ID,
        Kind.kind == REGISTRATION_KIND,
        Kind.namespace == CONNECTOR_APP_NAMESPACE,
        Kind.is_active == active,
    )


def _scan(db: Session, cursor: int, *, active: bool, batch_size: int):
    """Read a page without loading or decrypting any client credentials."""
    spec = Kind.json["spec"]
    rows = (
        _registrations(db, active=active)
        .with_entities(Kind.id, spec["appId"], spec["epoch"], Kind.updated_at)
        # InnoDB appends the primary key to this index. Without the hint,
        # MySQL can merge indexes and sort all remaining matching rows.
        .with_hint(
            Kind, "FORCE INDEX (ix_kinds_user_kind_ns_active)", dialect_name="mysql"
        )
        .filter(Kind.id > cursor)
        .order_by(Kind.id)
        .limit(batch_size)
        .all()
    )
    next_cursor = rows[-1][0] if len(rows) == batch_size else 0
    return rows, next_cursor


def _obsolete_ids(db: Session, rows) -> set[int]:
    owner_ids = {owner for _, owner, _, _ in rows if type(owner) is int and owner > 0}
    if not owner_ids:
        return set()
    # A disabled app may be enabled again with the same epoch. Keep its client.
    epochs = dict(
        db.query(Kind.id, Kind.json["spec"]["oauthClientEpoch"])
        .filter(
            Kind.id.in_(owner_ids),
            Kind.user_id == CONNECTOR_APP_USER_ID,
            Kind.kind == CONNECTOR_APP_KIND,
            Kind.namespace == CONNECTOR_APP_NAMESPACE,
        )
        .all()
    )
    return {
        row_id
        for row_id, owner, registered_epoch, _ in rows
        if type(owner) is int
        and owner > 0
        and isinstance(registered_epoch, str)
        and (owner not in epochs or registered_epoch != str(epochs[owner] or ""))
    }


def cleanup_oauth_registrations(db: Session, *, batch_size: int = BATCH_SIZE) -> dict:
    """Retire obsolete rows, then delete them after the in-flight grant window."""
    if batch_size < 1:
        raise ValueError("Registration cleanup batch size must be positive")
    state = (
        db.query(SystemConfig)
        .filter_by(config_key=CURSOR_KEY)
        .with_for_update()
        .one_or_none()
    )
    if state is None:
        state = SystemConfig(config_key=CURSOR_KEY)
        db.add(state)
    cursors = state.config_value or {}
    active, next_active = _scan(
        db, int(cursors.get("active", 0)), active=True, batch_size=batch_size
    )
    retired, next_retired = _scan(
        db, int(cursors.get("retired", 0)), active=False, batch_size=batch_size
    )
    now = db.query(func.current_timestamp()).scalar()
    cutoff = now - timedelta(
        seconds=settings.CONNECTOR_OAUTH_SESSION_TTL_SECONDS + REFRESH_LEASE_SECONDS
    )
    aged = [row for row in retired if row[3] is not None and row[3] <= cutoff]
    obsolete_active = _obsolete_ids(db, active)
    obsolete_retired = _obsolete_ids(db, aged)
    marked = deleted = 0
    if obsolete_active:
        marked = (
            _registrations(db, active=True)
            .filter(Kind.id.in_(obsolete_active))
            .update(
                {Kind.is_active: False, Kind.updated_at: now}, synchronize_session=False
            )
        )
    if obsolete_retired:
        deleted = (
            _registrations(db, active=False)
            .filter(Kind.id.in_(obsolete_retired), Kind.updated_at <= cutoff)
            .delete(synchronize_session=False)
        )
    state.config_value = {"active": next_active, "retired": next_retired}
    db.commit()
    return {
        "scanned": len(active) + len(retired),
        "retired": marked,
        "deleted": deleted,
    }
