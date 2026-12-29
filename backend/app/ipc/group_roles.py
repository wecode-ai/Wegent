# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.ipc.client import post, socket_path
from app.schemas.namespace import GroupRole

Membership = tuple[str, str, str | None, str | None]


class GroupRoles(BaseModel):
    effective: GroupRole | None
    without_namespace: GroupRole | None


class Memberships(BaseModel):
    entries: list[Membership]
    entity_types: list[str]


class Matches(BaseModel):
    matched: list[str]


def _scope(db: Session, user_id: int) -> dict:
    from app.services.execution_permission_scope import is_execution_resource_scope
    from app.services.external_entity_resolver import (
        get_entity_resolution_context,
        read_only_entity_resolution_active,
    )

    context = get_entity_resolution_context(db)
    return {
        "user_id": user_id,
        "execution": is_execution_resource_scope(),
        "read_only": read_only_entity_resolution_active()
        or bool(context and context.read_only),
    }


def _request(db: Session, endpoint: str, payload: dict) -> bytes:
    # The Rust reader sees committed state. Never flush or publish this
    # session's pending changes to obtain a permission or configuration flag.
    return post(socket_path(), endpoint, payload)


def read_group_roles(db: Session, user_id: int, group_name: str) -> GroupRoles:
    data = _request(
        db, "/uds/groups/roles", {"user_id": user_id, "group_name": group_name}
    )
    return GroupRoles.model_validate_json(data)


def read_memberships(
    db: Session, user_id: int, names: list[str] | None
) -> list[Membership]:
    from app.services.external_entity_resolver import get_all_entity_types

    if names == []:
        return []
    data = _request(
        db,
        "/uds/groups/memberships",
        {"scope": _scope(db, user_id), "group_names": names},
    )
    result = Memberships.model_validate_json(data)
    # A missing provider might suppress a restrictive grant at the nearest level.
    if set(result.entity_types) != set(get_all_entity_types()):
        raise RuntimeError("Group membership provider mismatch")
    return result.entries


def match_bindings(
    db: Session, user_id: int, entity_type: str, entity_ids: list[str]
) -> list[str]:
    if not entity_ids:
        return []
    data = _request(
        db,
        "/uds/entities/matches",
        {
            "scope": _scope(db, user_id),
            "entity_type": entity_type,
            "entity_ids": entity_ids,
        },
    )
    return Matches.model_validate_json(data).matched
