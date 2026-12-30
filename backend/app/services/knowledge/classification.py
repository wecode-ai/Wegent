"""Read-only sharing facts for library classification."""

import logging
from collections import defaultdict

from sqlalchemy import Integer, String, cast, or_
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.resource_member import (
    APPROVED_MEMBER_STATUS_VALUES,
    KNOWLEDGE_BASE_RESOURCE_TYPE_VALUES,
    ResourceMember,
)
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.services.external_entity_resolver import get_all_entity_types
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)


def _share_roles(db: Session, ids: list[int]) -> dict[int, set[tuple[str, str]]]:
    """Collapse relationships to role/entity classes, rather than share lists."""
    user_identity: ColumnElement[str] = cast(User.id, String)
    namespace_identity: ColumnElement[str] = cast(Namespace.id, String)
    if db.get_bind().dialect.name == "mysql":
        # A numeric-to-text cast inherits the connection collation, which can
        # differ from the historical resource_members table collation.
        user_identity = user_identity.collate("utf8mb4_bin")
        namespace_identity = namespace_identity.collate("utf8mb4_bin")
    # Match the recipient by primary key, without expanding team membership.
    recipient_id = cast(ResourceMember.entity_id, Integer)
    existing_user = (
        db.query(User.id)
        .filter(
            User.id == recipient_id,
            user_identity == ResourceMember.entity_id,
            User.id != Kind.user_id,
        )
        .exists()
    )
    active_namespace = (
        db.query(Namespace.id)
        .filter(
            Namespace.id == recipient_id,
            # Numeric casts alone also accept malformed IDs such as "12abc".
            namespace_identity == ResourceMember.entity_id,
            Namespace.is_active.is_(True),
        )
        .exists()
    )
    rows = (
        db.query(
            ResourceMember.resource_id, ResourceMember.role, ResourceMember.entity_type
        )
        .join(Kind, Kind.id == ResourceMember.resource_id)
        .filter(
            ResourceMember.resource_id.in_(ids),
            ResourceMember.resource_type.in_(KNOWLEDGE_BASE_RESOURCE_TYPE_VALUES),
            ResourceMember.status.in_(APPROVED_MEMBER_STATUS_VALUES),
            ResourceMember.entity_id != "",
            or_(ResourceMember.entity_type != "namespace", active_namespace),
            or_(ResourceMember.entity_type != "user", existing_user),
        )
        .distinct()
        .all()
    )
    roles: dict[int, set[tuple[str, str]]] = defaultdict(set)
    for kb_id, role, entity_type in rows:
        roles[kb_id].add((role, entity_type))
    return roles


def _library_shares(roles: set[tuple[str, str]], entity_types: set[str]) -> bool | None:
    unknown = False
    for role, entity_type in roles:
        if entity_type not in entity_types or role not in {r.value for r in BaseRole}:
            unknown = True
            continue
        # Granted reading includes restricted analysis, independently of the
        # separate requirement for discovering or opening the library page.
        return True
    return None if unknown else False


@trace_sync("knowledge.classification.facts")
def effective_read_shares(db: Session, ids: list[int]) -> dict[int, bool | None]:
    """Classify already authorized personal libraries without reloading their kinds."""
    result: dict[int, bool | None] = dict.fromkeys(ids)
    if not ids:
        return result
    try:
        # A metadata failure must not poison the surrounding read transaction.
        with db.begin_nested():
            roles = _share_roles(db, ids)
            entity_types = {"user", "namespace", *get_all_entity_types()}
            for kb_id in ids:
                result[kb_id] = _library_shares(roles[kb_id], entity_types)
    except Exception as exc:
        logger.warning(
            "Classification facts unavailable error_type=%s", type(exc).__name__
        )
        return dict.fromkeys(ids)
    return result
