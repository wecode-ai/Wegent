# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Ownership of Ghost resources materialized by the public Bot editor."""

from uuid import uuid4

from sqlalchemy import Integer, cast, exists, func, or_
from sqlalchemy.orm import Query, Session, aliased

from app.models.kind import Kind
from app.services.knowledge.knowledge_visibility_query import knowledge_base_json_text

_OWNER_KEY = "_public_bot_owner_id"


def ghost_owner_id(ghost: Kind) -> int | None:
    return ghost.json.get(_OWNER_KEY) if isinstance(ghost.json, dict) else None


def ghost_json_with_owner(ghost_json: dict, owner_id: int | None) -> dict:
    data = dict(ghost_json)
    data.pop(_OWNER_KEY, None)
    if owner_id is not None:
        data[_OWNER_KEY] = owner_id
    return data


def lock_public_ghost(db: Session, name: str, namespace: str) -> Kind | None:
    return (
        db.query(Kind)
        .filter_by(user_id=0, kind="Ghost", name=name, namespace=namespace)
        .with_for_update()
        .populate_existing()
        .first()
    )


def public_ghost_id(db: Session, ref: tuple[str, str] | None) -> int | None:
    if ref is None:
        return None
    name, namespace = ref
    row = (
        db.query(Kind.id)
        .filter_by(user_id=0, kind="Ghost", name=name, namespace=namespace)
        .with_for_update()
        .first()
    )
    return row.id if row else None


def ghost_reference(bot_json: dict) -> tuple[str, str] | None:
    spec = bot_json.get("spec") if isinstance(bot_json, dict) else None
    ref = spec.get("ghostRef") if isinstance(spec, dict) else None
    if isinstance(ref, dict):
        name = ref.get("name")
        namespace = ref.get("namespace", "default")
        if isinstance(name, str) and name and isinstance(namespace, str):
            return name, namespace
    return None


def _ghost_references(db: Session, ghost: Kind, kind: str) -> Query[Kind]:
    # Bound the locking read to this reference even when table statistics are stale.
    columns = Kind.__table__.c
    return (
        db.query(Kind)
        .with_hint(Kind, "FORCE INDEX (ix_kinds_ghost_reference)", dialect_name="mysql")
        .filter(
            Kind.kind == kind,
            columns.referenced_ghost_name == ghost.name,
            columns.referenced_ghost_namespace == ghost.namespace,
            Kind.id != ghost.id,
        )
    )


def ghost_references(db: Session, ghost: Kind) -> tuple[Query[Kind], Query[Kind]]:
    bots = _ghost_references(db, ghost, "Bot")
    descendants = _ghost_references(db, ghost, "Ghost")
    if ghost.namespace.lower() != "default":
        return bots, descendants

    personal = aliased(Kind)
    shadow = (
        exists()
        .where(
            personal.kind == "Ghost",
            personal.namespace == ghost.namespace,
            personal.name == ghost.name,
            personal.is_active.is_(True),
        )
        .correlate(Kind)
    )
    base_owner = knowledge_base_json_text(db, "$.spec.baseGhostRef.user_id")
    base_owner = cast(func.coalesce(func.nullif(base_owner, ""), "0"), Integer)
    return (
        bots.filter(
            or_(Kind.user_id == 0, ~shadow.where(personal.user_id == Kind.user_id))
        ),
        descendants.filter(
            or_(base_owner == 0, ~shadow.where(personal.user_id == base_owner))
        ),
    )


def has_ghost_references(
    db: Session, ghost: Kind, excluding_bot_id: int | None = None
) -> bool:
    bots, descendants = ghost_references(db, ghost)
    if excluding_bot_id is not None:
        bots = bots.filter(Kind.id != excluding_bot_id)
    return any(
        query.with_entities(Kind.id).with_for_update(read=True).first() is not None
        for query in (bots, descendants)
    )


def save_bot_ghost(db: Session, source: Kind, data: dict, owner_id: int | None) -> Kind:
    """Update an owned Ghost in place or create an isolated copy of a shared one."""
    if (
        owner_id is not None
        and ghost_owner_id(source) == owner_id
        and not has_ghost_references(db, source, owner_id)
    ):
        source.json = ghost_json_with_owner(data, owner_id)
        return source

    suffix = f"-{uuid4().hex}"
    name = f"{source.name[:100 - len(suffix)]}{suffix}"
    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name=name,
        namespace=source.namespace,
        json=ghost_json_with_owner(
            {
                **data,
                "metadata": {
                    **(data.get("metadata") or {}),
                    "name": name,
                    "namespace": source.namespace,
                },
            },
            owner_id,
        ),
        is_active=True,
    )
    db.add(ghost)
    return ghost


def retire_bot_ghost(
    db: Session,
    ref: tuple[str, str] | None,
    owner_id: int,
    current_ref: tuple[str, str] | None = None,
) -> None:
    if ref is None or ref == current_ref:
        return
    if current_ref is not None and public_ghost_id(db, current_ref) == public_ghost_id(
        db, ref
    ):
        return
    ghost = lock_public_ghost(db, *ref)
    if ghost is None or ghost_owner_id(ghost) != owner_id:
        return
    if has_ghost_references(db, ghost, owner_id):
        ghost.json = ghost_json_with_owner(ghost.json, None)
    else:
        db.delete(ghost)
