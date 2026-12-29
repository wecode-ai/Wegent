# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Read direct and entity-derived namespace membership for knowledge access."""

from typing import Optional

from sqlalchemy.orm import Query, Session

from app.models.namespace import Namespace
from app.models.resource_member import MemberStatus, ResourceMember
from app.schemas.namespace import GroupRole

NAMESPACE_RESOURCE_TYPE = "Namespace"


def get_namespace_id_by_name(db: Session, group_name: str) -> Optional[int]:
    """Get namespace ID by name."""
    namespace = (
        db.query(Namespace)
        .filter(Namespace.name == group_name, Namespace.is_active)
        .first()
    )
    return namespace.id if namespace else None


def get_group_member(
    db: Session, group_name: str, user_id: int
) -> Optional[ResourceMember]:
    """
    Get group membership record for a user.

    Args:
        db: Database session
        group_name: Group name
        user_id: User ID

    Returns:
        ResourceMember if found, None otherwise
    """
    namespace_id = get_namespace_id_by_name(db, group_name)
    if not namespace_id:
        return None

    return (
        db.query(ResourceMember)
        .filter(
            ResourceMember.resource_type == NAMESPACE_RESOURCE_TYPE,
            ResourceMember.resource_id == namespace_id,
            ResourceMember.entity_type == "user",
            ResourceMember.entity_id == str(user_id),
            ResourceMember.status == MemberStatus.APPROVED.value,
        )
        .first()
    )


def get_user_role_in_group(
    db: Session, user_id: int, group_name: str
) -> Optional[GroupRole]:
    """
    Get user's role in a specific group.

    Args:
        db: Database session
        user_id: User ID
        group_name: Group name

    Returns:
        GroupRole if user is a member, None otherwise
    """
    member = get_group_member(db, group_name, user_id)
    if member and member.role:
        try:
            return GroupRole(member.role)
        except ValueError:
            return None
    return None


def iter_user_groups_with_roles(
    db: Session,
    user_id: int,
    *,
    deduplicate: bool = True,
    group_names: list[str] | Query | None = None,
) -> list[tuple[str, str, Optional[str], Optional[str]]]:
    """Get all group names and roles for a user, including entity paths.

    Returns tuples of (group_name, role, source_entity_type, source_entity_id).
    For direct user memberships, source is ('user', user_id).
    For entity-derived memberships, source is (entity_type, entity_id).

    By default the highest role wins. Set deduplicate=False to retain source
    facts for policies that intentionally use different membership sources.

    Args:
        db: Database session
        user_id: User ID
        group_names: Optional exact scope; include ancestors when inheritance is needed.

    Returns:
        List of tuples (group_name, role, source_entity_type, source_entity_id)
    """
    from app.schemas.base_role import get_highest_role
    from app.services.external_entity_resolver import (
        get_all_entity_types,
        get_entity_resolver,
    )

    selected_namespaces = (
        db.query(Namespace.id).filter(
            Namespace.is_active.is_(True), Namespace.name.in_(group_names)
        )
        if group_names is not None
        else None
    )

    # 1) Direct user memberships
    direct_query = db.query(ResourceMember).filter(
        ResourceMember.resource_type == NAMESPACE_RESOURCE_TYPE,
        ResourceMember.entity_type == "user",
        ResourceMember.entity_id == str(user_id),
        ResourceMember.status == MemberStatus.APPROVED.value,
    )
    if selected_namespaces is not None:
        direct_query = direct_query.filter(
            ResourceMember.resource_id.in_(selected_namespaces)
        )
    direct_memberships = direct_query.all()

    # Collect namespace info
    namespace_ids = [m.resource_id for m in direct_memberships]
    namespaces = (
        (
            db.query(Namespace)
            .filter(Namespace.id.in_(namespace_ids), Namespace.is_active)
            .all()
        )
        if namespace_ids
        else []
    )
    namespace_map = {n.id: n.name for n in namespaces}

    # group_name -> list of (role, source_entity_type, source_entity_id)
    group_entries: dict[str, list[tuple[str, Optional[str], Optional[str]]]] = {}

    for m in direct_memberships:
        group_name = namespace_map.get(m.resource_id)
        if group_name:
            group_entries.setdefault(group_name, []).append(
                (m.role, "user", str(user_id))
            )

    # 2) Entity-derived memberships
    for entity_type in get_all_entity_types():
        resolver = get_entity_resolver(entity_type)
        if not resolver:
            continue

        # Resource visibility cannot identify which binding granted a role.
        entity_query = db.query(ResourceMember).filter(
            ResourceMember.resource_type == NAMESPACE_RESOURCE_TYPE,
            ResourceMember.entity_type == entity_type,
            ResourceMember.status == MemberStatus.APPROVED.value,
        )
        if selected_namespaces is not None:
            entity_query = entity_query.filter(
                ResourceMember.resource_id.in_(selected_namespaces)
            )
        entity_members = entity_query.all()
        if not entity_members:
            continue
        matched_entity_ids = set(
            resolver.match_entity_bindings(
                db, user_id, entity_type, list({m.entity_id for m in entity_members})
            )
        )
        entity_members = [
            member
            for member in entity_members
            if member.entity_id in matched_entity_ids
        ]

        entity_namespace_ids = [m.resource_id for m in entity_members]
        entity_namespaces = (
            (
                db.query(Namespace)
                .filter(Namespace.id.in_(entity_namespace_ids), Namespace.is_active)
                .all()
            )
            if entity_namespace_ids
            else []
        )
        entity_namespace_map = {n.id: n.name for n in entity_namespaces}

        for m in entity_members:
            group_name = entity_namespace_map.get(m.resource_id)
            if not group_name:
                continue
            group_entries.setdefault(group_name, []).append(
                (m.role, entity_type, m.entity_id)
            )

    if not deduplicate:
        return [
            (group_name, role, src_type, src_id)
            for group_name, entries in group_entries.items()
            for role, src_type, src_id in entries
        ]

    # Deduplicate: same group -> highest role, keep source of winning role
    result = []
    for group_name, entries in group_entries.items():
        roles = [e[0] for e in entries]
        highest = get_highest_role(roles)
        # Find first entry with highest role as representative source
        for role, src_type, src_id in entries:
            if role == highest:
                result.append((group_name, highest, src_type, src_id))
                break

    return result
