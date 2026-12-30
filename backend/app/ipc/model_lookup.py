# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Resolve model identities before reading their stored spec in the caller."""

from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.ipc.client import post, socket_path
from app.models.kind import Kind


class Identity(BaseModel):
    id: int
    user_id: int
    name: str
    namespace: str


class Resources(BaseModel):
    identities: list[Identity]
    category: str | None
    name: str | None = None


def _lookup(db: Session, payload: dict) -> Resources:
    return Resources.model_validate_json(
        post(socket_path(), "/uds/models/lookup", payload)
    )


def _load(db: Session, payload: dict) -> list[Kind]:
    identities = _lookup(db, payload).identities
    if not identities:
        return []
    # Only materialize the authorized rows. Never substitute a new owner or
    # renamed model if the local transaction and the service disagree.
    expected = {item.id: item for item in identities}
    rows = (
        db.query(Kind)
        .filter(
            Kind.kind == "Model", Kind.is_active.is_(True), Kind.id.in_(list(expected))
        )
        .all()
    )
    return [
        row
        for row in rows
        if (row.user_id, row.name, row.namespace)
        == (expected[row.id].user_id, expected[row.id].name, expected[row.id].namespace)
    ]


def owned_models(db: Session, user_id: int, refs: list[tuple[str, str]]) -> list[Kind]:
    if not refs:
        return []
    return _load(
        db,
        {
            "scope": "owned",
            "user_id": user_id,
            "refs": [
                {"name": name, "namespace": namespace}
                for name, namespace in dict.fromkeys(refs)
            ],
        },
    )


def scoped_model(
    db: Session, *, name: str, namespace: str, model_type: str, user_id: int
) -> Kind | None:
    if model_type == "public":
        rows = owned_models(db, 0, [(name, "default")])
    elif model_type == "user":
        rows = owned_models(db, user_id, [(name, namespace)])
    elif model_type == "group" and namespace and namespace.strip().lower() != "default":
        rows = _load(db, {"scope": "group", "name": name, "namespace": namespace})
    else:
        return None
    return rows[0] if rows else None


def retrieval_model(
    db: Session, *, user_id: int, name: str, namespace: str
) -> Resources:
    return _lookup(
        db,
        {
            "scope": "retrieval",
            "user_id": user_id,
            "name": name,
            "namespace": namespace,
        },
    )
