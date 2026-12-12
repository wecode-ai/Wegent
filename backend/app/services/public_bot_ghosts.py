# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Ownership of Ghost resources materialized by the public Bot editor."""

from uuid import uuid4

from sqlalchemy import func, or_
from sqlalchemy.orm import Query, Session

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


def ghost_reference(bot_json: dict) -> tuple[str, str] | None:
    spec = bot_json.get("spec") if isinstance(bot_json, dict) else None
    ref = spec.get("ghostRef") if isinstance(spec, dict) else None
    if isinstance(ref, dict):
        name = ref.get("name")
        namespace = ref.get("namespace", "default")
        if isinstance(name, str) and name and isinstance(namespace, str):
            return name, namespace
    return None


def ghost_referencing_bots(db: Session, ghost: Kind) -> Query[Kind]:
    name = knowledge_base_json_text(db, "$.spec.ghostRef.name")
    namespace = knowledge_base_json_text(db, "$.spec.ghostRef.namespace")
    default_namespace = func.coalesce(func.nullif(namespace, ""), "default")
    if db.get_bind().dialect.name == "mysql":
        name = name.collate("utf8mb4_unicode_ci")
        namespace = namespace.collate("utf8mb4_unicode_ci")
        default_namespace = default_namespace.collate("utf8mb4_unicode_ci")
    matching_namespace = or_(
        namespace == ghost.namespace, default_namespace == ghost.namespace
    )
    return db.query(Kind).filter(
        Kind.kind == "Bot", name == ghost.name, matching_namespace
    )


def _has_other_references(db: Session, ghost: Kind, owner_id: int) -> bool:
    return (
        ghost_referencing_bots(db, ghost)
        .filter(Kind.id != owner_id)
        .with_entities(Kind.id)
        .first()
        is not None
    )


def save_bot_ghost(db: Session, source: Kind, data: dict, owner_id: int | None) -> Kind:
    """Update an owned Ghost in place or create an isolated copy of a shared one."""
    if (
        owner_id is not None
        and ghost_owner_id(source) == owner_id
        and not _has_other_references(db, source, owner_id)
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
    ghost = lock_public_ghost(db, *ref)
    if ghost is None or ghost_owner_id(ghost) != owner_id:
        return
    if current_ref is not None:
        current = lock_public_ghost(db, *current_ref)
        if current is not None and current.id == ghost.id:
            return
    if _has_other_references(db, ghost, owner_id):
        ghost.json = ghost_json_with_owner(ghost.json, None)
    else:
        db.delete(ghost)
