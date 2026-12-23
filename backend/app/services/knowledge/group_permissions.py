"""Knowledge-specific consumers of the shared membership service."""

from typing import cast

from sqlalchemy.orm import Session

from app.ipc.group_roles import Membership, read_memberships
from app.schemas.base_role import has_permission
from app.schemas.namespace import GroupRole
from app.services.execution_permission_scope import is_execution_resource_scope
from app.services.external_entity_resolver import (
    get_entity_resolution_context,
    read_only_entity_resolution_active,
)
from app.services.group_permission import get_effective_roles_in_groups


def load_memberships(db: Session, user_id: int, names: list[str]) -> list[Membership]:
    chain = sorted(
        {
            "/".join(name.split("/")[:depth])
            for name in names
            for depth in range(1, name.count("/") + 2)
        }
    )
    context = get_entity_resolution_context(db)
    if context is None:
        return read_memberships(db, user_id, chain)
    # Evaluate denials and positive grants from the same membership snapshot.
    cache = cast(
        dict[tuple[int, bool, bool, tuple[str, ...]], list[Membership]],
        context.facts.setdefault("knowledge-memberships", {}),
    )
    key = (
        user_id,
        is_execution_resource_scope(),
        context.read_only or read_only_entity_resolution_active(),
        tuple(chain),
    )
    if key not in cache:
        cache[key] = read_memberships(db, user_id, chain)
    return cache[key]


def get_effective_role_in_group(
    db: Session, user_id: int, group_name: str
) -> GroupRole | None:
    entries = load_memberships(db, user_id, [group_name])
    return get_effective_roles_in_groups(
        db,
        user_id,
        [group_name],
        memberships=[row for row in entries if row[2] != "namespace"],
    ).get(group_name)


def get_restricted_analyst_groups(
    db: Session, user_id: int, group_names: list[str]
) -> set[str]:
    roles = get_effective_roles_in_groups(
        db, user_id, group_names, memberships=load_memberships(db, user_id, group_names)
    )
    return {name for name, role in roles.items() if role == GroupRole.RestrictedAnalyst}


def is_restricted_analyst(db: Session, user_id: int, group_name: str) -> bool:
    return group_name in get_restricted_analyst_groups(db, user_id, [group_name])


def check_group_permission(
    db: Session, user_id: int, group_name: str, required_role: GroupRole | str
) -> bool:
    role = get_effective_role_in_group(db, user_id, group_name)
    return role is not None and has_permission(role, required_role)
