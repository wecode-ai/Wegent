# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Deployment hooks for the native knowledge catalog.

The defaults apply direct-access visibility and namespace levels. A deployment
with another authorization or level model registers its implementations at
startup, so the catalog contract stays independent of providers.
"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy import case, select
from sqlalchemy.orm import Query, Session
from sqlalchemy.sql import ColumnElement

from app.models.kind import Kind
from app.models.namespace import Namespace
from app.schemas.knowledge import ResourceScope
from app.schemas.namespace import GroupLevel
from app.services.knowledge.namespace_utils import (
    PERSONAL_NAMESPACE,
    classify_namespace_level,
    load_active_namespace_map,
)


@dataclass(frozen=True)
class CatalogAccess:
    """Authorized candidate rows plus the context a binding filter needs."""

    query: Query | None
    context: Any
    organization_names: frozenset[str]


CatalogAccessResolver = Callable[
    [Session, int, tuple[int, ...], ResourceScope, str | None], CatalogAccess
]
BindingGroupFilter = Callable[[Session, Query, CatalogAccess, str], Query]
CatalogLevel = str
LevelClassifier = Callable[
    [Session, list[tuple[int, str]]], dict[int, tuple[CatalogLevel, str | None]]
]
LevelExpression = Callable[[Session], ColumnElement[str]]


def resolve_direct_access(
    db: Session,
    user_id: int,
    candidate_ids: tuple[int, ...],
    scope: ResourceScope,
    group_name: str | None,
) -> CatalogAccess:
    # Imported lazily so deployments that replace this default can import the
    # hooks without the direct-access helpers.
    from app.services.knowledge.knowledge_visibility_query import (
        apply_direct_access_filter,
        build_direct_access_query_context,
        build_knowledge_base_visibility_query,
    )

    context = build_direct_access_query_context(
        db, user_id, candidate_ids=list(candidate_ids) or None
    )
    query = build_knowledge_base_visibility_query(
        db,
        user_id=user_id,
        scope=scope,
        group_name=group_name,
        permission_context=context,
    )
    if query is not None:
        # Visibility predicates use EXISTS and the base query has one row per Kind.
        query = apply_direct_access_filter(db, query, user_id, context)
    return CatalogAccess(
        query=query, context=context, organization_names=context.organization_names
    )


def filter_direct_access_binding_group(
    db: Session, query: Query, access: CatalogAccess, group_name: str
) -> Query:
    from app.services.knowledge.knowledge_visibility_query import (
        filter_knowledge_bases_for_agent_group,
    )

    return filter_knowledge_bases_for_agent_group(db, query, access.context, group_name)


def classify_namespace_levels(
    db: Session, rows: list[tuple[int, str]]
) -> dict[int, tuple[CatalogLevel, str | None]]:
    namespaces = load_active_namespace_map(db, {namespace for _, namespace in rows})
    return {
        knowledge_base_id: (
            classify_namespace_level(namespace, namespaces.get(namespace)),
            None,
        )
        for knowledge_base_id, namespace in rows
    }


_access_resolver: CatalogAccessResolver = resolve_direct_access
_binding_group_filter: BindingGroupFilter = filter_direct_access_binding_group
_level_classifier: LevelClassifier = classify_namespace_levels
_level_expression: LevelExpression | None = None


def register_catalog_access(
    resolver: CatalogAccessResolver, binding_group_filter: BindingGroupFilter
) -> None:
    """Route catalog authorization and group eligibility through a deployment."""
    global _access_resolver, _binding_group_filter
    _access_resolver = resolver
    _binding_group_filter = binding_group_filter


def register_catalog_level_classifier(
    classifier: LevelClassifier, expression: LevelExpression
) -> None:
    """Register the SQL level and page-only presentation classifier."""
    global _level_classifier, _level_expression
    _level_classifier = classifier
    _level_expression = expression


def resolve_catalog_access(
    db: Session,
    user_id: int,
    candidate_ids: tuple[int, ...],
    scope: ResourceScope,
    group_name: str | None,
) -> CatalogAccess:
    return _access_resolver(db, user_id, candidate_ids, scope, group_name)


def filter_catalog_binding_group(
    db: Session, query: Query, access: CatalogAccess, group_name: str
) -> Query:
    return _binding_group_filter(db, query, access, group_name)


def classify_catalog_levels(
    db: Session, rows: list[tuple[int, str]]
) -> dict[int, tuple[CatalogLevel, str | None]]:
    return _level_classifier(db, rows)


def uses_default_catalog_levels() -> bool:
    return _level_expression is None


def catalog_level_expression(db: Session):
    return _level_expression(db) if _level_expression else catalog_namespace_level()


def catalog_namespace_level():
    """Classify spaces using the database's namespace comparison semantics."""
    organization = (
        select(Namespace.id)
        .where(
            Namespace.name == Kind.namespace,
            Namespace.name != "",
            Namespace.is_active.is_(True),
            Namespace.level == GroupLevel.organization.value,
        )
        .correlate(Kind)
        .exists()
    )
    return case(
        (Kind.namespace == PERSONAL_NAMESPACE, "personal"),
        (organization, "organization"),
        else_="group",
    ).label("knowledge_level")
