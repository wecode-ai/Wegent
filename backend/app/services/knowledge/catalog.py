# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Authorized native knowledge base discovery for web and MCP."""

from dataclasses import dataclass, field
from typing import Literal

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument
from app.models.namespace import Namespace
from app.schemas.knowledge import (
    KnowledgeBaseType,
    KnowledgeCatalogItem,
    KnowledgeCatalogResponse,
    ResourceScope,
)
from app.services.knowledge.catalog_providers import (
    catalog_namespace_level,
    classify_catalog_levels,
    filter_catalog_binding_group,
    resolve_catalog_access,
    uses_default_catalog_levels,
)
from app.services.knowledge.knowledge_visibility_query import (
    knowledge_base_json_text,
)
from app.services.knowledge.namespace_utils import NamespaceLevel

KnowledgeCategory = Literal["all", "document", "code"]
KnowledgeCatalogSort = Literal["created", "updated", "name", "group"]


@dataclass(frozen=True)
class KnowledgeCatalogFilters:
    scope: ResourceScope = ResourceScope.ALL
    group_name: str | None = None
    keyword: str | None = None
    match_description: bool = False
    owner_user_ids: tuple[int, ...] = ()
    category: KnowledgeCategory = "all"
    include_code: bool = True
    space_level: NamespaceLevel | None = None
    space_namespace: str | None = None
    level: str | None = None
    binding_group: str | None = None
    candidate_ids: tuple[int, ...] = ()
    sort_by: KnowledgeCatalogSort = "created"
    ascending: bool = False
    offset: int = 0
    limit: int = 50
    include_code_availability: bool = False


@dataclass
class KnowledgeCatalogPage:
    items: list[Kind]
    total: int
    space_counts: dict[str, int]
    organization_count: int = 0
    level_counts: dict[str, int] = field(default_factory=dict)
    levels: dict[int, tuple[str, str | None]] = field(default_factory=dict)
    spaces: dict[int, tuple[NamespaceLevel, str | None]] = field(default_factory=dict)
    has_code_knowledge_bases: bool | None = None


def _apply_candidate_filters(query, filters: KnowledgeCatalogFilters):

    if filters.candidate_ids:
        query = query.filter(Kind.id.in_(filters.candidate_ids))
    if filters.owner_user_ids:
        query = query.filter(Kind.user_id.in_(filters.owner_user_ids))
    return query


def _code_condition(db: Session):
    return knowledge_base_json_text(db, "$.spec.kbType") == (
        KnowledgeBaseType.CODE_WIKI.value
    )


def _apply_catalog_filters(db: Session, query, filters: KnowledgeCatalogFilters):
    keyword = (filters.keyword or "").strip().lower()
    if keyword:
        # Use a portable escape character and match SQL wildcards literally.
        pattern = keyword.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        fields = ["$.spec.name"]
        if filters.match_description:
            fields.append("$.spec.description")
        query = query.filter(
            or_(
                *(
                    func.lower(knowledge_base_json_text(db, field)).like(
                        f"%{pattern}%", escape="!"
                    )
                    for field in fields
                )
            )
        )
    code = _code_condition(db)
    if filters.category == "code":
        query = query.filter(code) if filters.include_code else query.filter(False)
    elif filters.category == "document" or not filters.include_code:
        query = query.filter(~code)
    return query


def _count_levels(level_rows: list[tuple[int, str]], levels) -> dict[str, int]:
    counts: dict[str, int] = {}
    for knowledge_base_id, _ in level_rows:
        level = levels[knowledge_base_id][0]
        counts[level] = counts.get(level, 0) + 1
    return counts


def _apply_space_filter(query, filters, namespace_level):
    if filters.space_namespace is not None:
        query = query.filter(Kind.namespace == filters.space_namespace)
    if filters.space_level is not None:
        query = query.filter(namespace_level == filters.space_level)
    return query


def _namespace_display_name():
    return (
        select(func.coalesce(func.nullif(Namespace.display_name, ""), Namespace.name))
        .where(Namespace.name == Kind.namespace, Namespace.is_active.is_(True))
        .correlate(Kind)
        .scalar_subquery()
    )


def _sort_catalog(db: Session, query, filters: KnowledgeCatalogFilters):
    if filters.sort_by == "group":
        order_by = func.lower(func.coalesce(_namespace_display_name(), Kind.namespace))
    elif filters.sort_by == "name":
        order_by = func.lower(knowledge_base_json_text(db, "$.spec.name"))
    elif filters.sort_by == "updated":
        order_by = Kind.updated_at
    else:
        order_by = Kind.created_at
    return query.order_by(
        order_by.asc() if filters.ascending else order_by.desc(), Kind.id.desc()
    )


def list_knowledge_catalog(
    db: Session,
    user_id: int,
    filters: KnowledgeCatalogFilters,
    *,
    include_space_counts: bool = False,
    include_level_counts: bool = False,
) -> KnowledgeCatalogPage:
    """Search the authorized catalog, counting and paging unique native IDs."""
    access = resolve_catalog_access(
        db, user_id, filters.candidate_ids, filters.scope, filters.group_name
    )
    query = access.query
    has_code = False if filters.include_code_availability else None
    if query is None:
        return KnowledgeCatalogPage([], 0, {}, has_code_knowledge_bases=has_code)

    if filters.binding_group:
        query = filter_catalog_binding_group(db, query, access, filters.binding_group)
    query = _apply_candidate_filters(query, filters)
    if filters.include_code_availability and filters.include_code:
        # Availability is for the discovery/binding scope, before UI filters.
        has_code = (
            query.filter(_code_condition(db)).with_entities(Kind.id).first() is not None
        )
    query = _apply_catalog_filters(db, query, filters)
    level_counts: dict[str, int] = {}
    levels: dict[int, tuple[str, str | None]] = {}
    namespace_level = catalog_namespace_level()
    if filters.level or include_level_counts:
        if uses_default_catalog_levels():
            level_counts = dict(
                query.with_entities(namespace_level, func.count())
                .group_by("knowledge_level")
                .tuples()
                .all()
            )
            if filters.level:
                query = query.filter(namespace_level == filters.level)
        else:
            # Custom levels can depend on ACLs beyond the namespace.
            level_rows = query.with_entities(Kind.id, Kind.namespace).tuples().all()
            levels = classify_catalog_levels(db, level_rows)
            level_counts = _count_levels(level_rows, levels)
            if filters.level:
                matching_ids = [
                    knowledge_base_id
                    for knowledge_base_id, (level, _) in levels.items()
                    if level == filters.level
                ]
                if not matching_ids:
                    return KnowledgeCatalogPage(
                        [],
                        0,
                        {},
                        level_counts=level_counts,
                        has_code_knowledge_bases=has_code,
                    )
                query = query.filter(Kind.id.in_(matching_ids))
    space_rows = (
        query.with_entities(Kind.namespace, namespace_level, func.count())
        .group_by(Kind.namespace, "knowledge_level")
        .tuples()
        .all()
        if include_space_counts
        else []
    )
    query = _apply_space_filter(query, filters, namespace_level)
    total = query.count()
    page = _sort_catalog(db, query, filters).offset(filters.offset).limit(filters.limit)
    spaces = {}
    if include_space_counts:
        rows = page.with_entities(
            Kind, namespace_level, _namespace_display_name()
        ).all()
        items = [kb for kb, _, _ in rows]
        spaces = {kb.id: (level, display) for kb, level, display in rows}
    else:
        items = page.all()
    return KnowledgeCatalogPage(
        items=items,
        total=total,
        space_counts={namespace: count for namespace, _, count in space_rows},
        organization_count=sum(
            count for _, level, count in space_rows if level == "organization"
        ),
        level_counts=level_counts,
        levels={kb.id: levels[kb.id] for kb in items} if levels else {},
        spaces=spaces,
        has_code_knowledge_bases=has_code,
    )


def get_document_counts(db: Session, knowledge_base_ids: list[int]) -> dict[int, int]:
    """Return total document counts for knowledge bases, including inactive docs."""
    if not knowledge_base_ids:
        return {}

    rows = (
        db.query(KnowledgeDocument.kind_id, func.count(KnowledgeDocument.id))
        .filter(KnowledgeDocument.kind_id.in_(knowledge_base_ids))
        .group_by(KnowledgeDocument.kind_id)
        .all()
    )
    return {knowledge_base_id: count for knowledge_base_id, count in rows}


def get_knowledge_catalog_response(
    db: Session, user_id: int, filters: KnowledgeCatalogFilters
) -> KnowledgeCatalogResponse:
    page = list_knowledge_catalog(
        db, user_id, filters, include_space_counts=True, include_level_counts=True
    )
    counts = get_document_counts(db, [kb.id for kb in page.items])
    items = []
    for kb in page.items:
        level, display_name = page.spaces[kb.id]
        knowledge_level, organization_name = page.levels.get(kb.id, (level, None))
        spec = kb.json.get("spec") or {}
        items.append(
            KnowledgeCatalogItem(
                id=kb.id,
                name=spec.get("name") or "",
                description=spec.get("description"),
                user_id=kb.user_id,
                namespace=kb.namespace,
                namespace_level=level,
                knowledge_level=knowledge_level,
                organization_name=organization_name,
                namespace_display_name=(
                    display_name
                    if display_name is not None
                    else kb.namespace if level != "personal" else None
                ),
                kb_type=spec.get("kbType") or KnowledgeBaseType.NOTEBOOK,
                document_count=counts.get(kb.id, 0),
                created_at=kb.created_at,
                updated_at=kb.updated_at,
            )
        )
    return KnowledgeCatalogResponse(
        items=items,
        total=page.total,
        returned_count=len(items),
        has_more=filters.offset + len(items) < page.total,
        offset=filters.offset,
        limit=filters.limit,
        space_counts=page.space_counts,
        organization_count=page.organization_count,
        level_counts=page.level_counts,
        has_code_knowledge_bases=page.has_code_knowledge_bases,
    )
