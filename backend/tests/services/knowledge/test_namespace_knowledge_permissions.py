# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import false, literal
from sqlalchemy.orm import Session

from app.core.exceptions import CustomHTTPException
from app.core.security import get_password_hash
from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument, KnowledgeFolder
from app.models.knowledge_artifact import KnowledgeArtifactRecord
from app.models.namespace import Namespace
from app.models.resource_member import MemberStatus, ResourceMember, ResourceRole
from app.models.task import TaskResource
from app.models.user import User
from app.schemas.knowledge import (
    DocumentSourceType,
    KnowledgeBaseCreate,
    KnowledgeBaseMigrateResponse,
    KnowledgeBaseUpdate,
    KnowledgeDocumentCreate,
    KnowledgeFolderCreate,
    KnowledgeFolderUpdate,
    ResourceScope,
)
from app.schemas.namespace import GroupRole
from app.services.knowledge import catalog_providers, knowledge_visibility_query
from app.services.knowledge.catalog import (
    KnowledgeCatalogFilters,
    get_catalog_navigation,
    get_knowledge_catalog_response,
    list_knowledge_catalog,
)
from app.services.knowledge.folder_service import KnowledgeFolderService
from app.services.knowledge.knowledge_service import (
    KnowledgeService,
)
from app.services.knowledge.knowledge_visibility_query import (
    get_acl_accessible_knowledge_base_ids,
    get_directly_accessible_knowledge_base_ids,
)
from app.services.knowledge.task_knowledge_base_service import (
    TaskKnowledgeBaseService,
)
from app.services.share import knowledge_share_service


def _create_user(test_db: Session, username: str, role: str = "user") -> User:
    user = User(
        user_name=username,
        password_hash=get_password_hash(f"{username}-secret"),
        email=f"{username}@example.com",
        is_active=True,
        git_info=None,
        role=role,
    )
    test_db.add(user)
    test_db.commit()
    test_db.refresh(user)
    return user


def _create_namespace(
    test_db: Session,
    owner: User,
    name: str,
    level: str = "group",
) -> Namespace:
    namespace = Namespace(
        name=name,
        display_name=name,
        owner_user_id=owner.id,
        visibility="internal",
        description="test namespace",
        level=level,
        is_active=True,
    )
    test_db.add(namespace)
    test_db.commit()
    test_db.refresh(namespace)
    return namespace


def _add_member(
    test_db: Session,
    namespace: Namespace,
    user: User,
    role: GroupRole,
    invited_by_user_id: int,
) -> ResourceMember:
    member = ResourceMember(
        resource_type="Namespace",
        resource_id=namespace.id,
        entity_type="user",
        entity_id=str(user.id),
        role=role.value,
        status=MemberStatus.APPROVED.value,
        invited_by_user_id=invited_by_user_id,
        share_link_id=0,
        reviewed_by_user_id=invited_by_user_id,
        copied_resource_id=0,
    )
    test_db.add(member)
    test_db.commit()
    test_db.refresh(member)
    return member


def _get_kind(test_db: Session, knowledge_base_id: int) -> Kind:
    kb = (
        test_db.query(Kind)
        .filter(Kind.id == knowledge_base_id, Kind.kind == "KnowledgeBase")
        .first()
    )
    assert kb is not None
    return kb


def _add_kb_member(
    test_db: Session,
    knowledge_base_id: int,
    user: User,
    role: ResourceRole,
    invited_by_user_id: int,
    status: str = MemberStatus.APPROVED.value,
    resource_type: str = "KnowledgeBase",
) -> ResourceMember:
    member = ResourceMember(
        resource_type=resource_type,
        resource_id=knowledge_base_id,
        entity_type="user",
        entity_id=str(user.id),
        role=role.value,
        status=status,
        invited_by_user_id=invited_by_user_id,
        share_link_id=0,
        reviewed_by_user_id=invited_by_user_id,
        copied_resource_id=0,
    )
    test_db.add(member)
    test_db.commit()
    test_db.refresh(member)
    return member


@pytest.mark.unit
def test_developer_can_create_group_knowledge_base(test_db: Session) -> None:
    owner = _create_user(test_db, "owner")
    developer = _create_user(test_db, "developer")
    namespace = _create_namespace(test_db, owner, "group-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        developer.id,
        KnowledgeBaseCreate(name="dev-kb", namespace=namespace.name),
    )

    kb = _get_kind(test_db, knowledge_base_id)
    assert kb.user_id == developer.id
    assert kb.namespace == namespace.name


@pytest.mark.unit
def test_developer_can_create_organization_knowledge_base(test_db: Session) -> None:
    owner = _create_user(test_db, "owner")
    developer = _create_user(test_db, "developer")
    namespace = _create_namespace(test_db, owner, "company-space", level="organization")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        developer.id,
        KnowledgeBaseCreate(name="company-kb", namespace=namespace.name),
    )

    kb = _get_kind(test_db, knowledge_base_id)
    assert kb.user_id == developer.id
    assert kb.namespace == namespace.name


@pytest.mark.unit
def test_public_agent_acl_access_only_allows_organization_knowledge_bases(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "public-agent-kb-owner")
    group_namespace = _create_namespace(test_db, owner, "public-agent-group")
    organization_namespace = _create_namespace(
        test_db,
        owner,
        "public-agent-organization",
        level="organization",
    )
    _add_member(test_db, group_namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, organization_namespace, owner, GroupRole.Owner, owner.id)
    group_kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="group-kb", namespace=group_namespace.name),
    )
    organization_kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="organization-kb",
            namespace=organization_namespace.name,
            direct_access_requirement="edit",
        ),
    )

    accessible_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=0,
        candidate_ids=[group_kb_id, organization_kb_id],
    )

    assert accessible_ids == {organization_kb_id}


@pytest.mark.unit
def test_all_scope_does_not_duplicate_organization_knowledge_base(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "org-owner")
    developer = _create_user(test_db, "org-developer")
    namespace = _create_namespace(test_db, owner, "company-space", level="organization")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="company-kb", namespace=namespace.name),
    )

    knowledge_bases = KnowledgeService.list_knowledge_bases(
        test_db,
        developer.id,
        ResourceScope.ALL,
    )

    matching_ids = [kb.id for kb in knowledge_bases if kb.id == knowledge_base_id]
    assert matching_ids == [knowledge_base_id]


@pytest.mark.unit
def test_catalog_organization_count_is_independent_of_space_filter(
    test_db: Session,
) -> None:
    """Company counts come from the catalog so they survive failed grouped navigation."""
    owner = _create_user(test_db, "catalog-org-owner")
    group_namespace = _create_namespace(test_db, owner, "catalog-group")
    organization_namespace = _create_namespace(
        test_db, owner, "catalog-company", level="organization"
    )
    _add_member(test_db, group_namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, organization_namespace, owner, GroupRole.Owner, owner.id)
    KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="catalog-personal", namespace="default"),
    )
    KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="catalog-group-kb", namespace=group_namespace.name),
    )
    KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="catalog-company-kb", namespace=organization_namespace.name
        ),
    )

    for space_level in (None, "personal", "group", "organization"):
        response = get_knowledge_catalog_response(
            test_db, owner.id, KnowledgeCatalogFilters(space_level=space_level)
        )
        assert response.organization_count == 1, space_level

    grouped_only = get_knowledge_catalog_response(
        test_db, owner.id, KnowledgeCatalogFilters(keyword="catalog-group")
    )
    assert grouped_only.organization_count == 0

    navigation = get_catalog_navigation(
        test_db, owner.id, include_counts=True, include_code=True
    ).model_dump()
    assert set(navigation) == {"kind", "groups", "organization", "summary"}
    assert navigation["kind"] == "navigation"
    assert navigation["summary"]["total_count"] == 3
    assert navigation["groups"] == [
        {
            "group_name": group_namespace.name,
            "group_display_name": group_namespace.display_name or group_namespace.name,
            "kb_count": 1,
        }
    ]
    directory = get_catalog_navigation(
        test_db, owner.id, include_counts=False, include_code=True
    )
    assert directory.summary is None
    assert directory.groups[0].kb_count is None


@pytest.mark.unit
def test_catalog_level_filter_precedes_counts_and_pagination(
    test_db: Session,
) -> None:
    """Level counts describe the keyword matches; the level filter narrows paging."""
    owner = _create_user(test_db, "catalog-level-owner")
    group_namespace = _create_namespace(test_db, owner, "catalog-level-group")
    organization_namespace = _create_namespace(
        test_db, owner, "catalog-level-company", level="organization"
    )
    _add_member(test_db, group_namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, organization_namespace, owner, GroupRole.Owner, owner.id)
    personal_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="level-personal", namespace="default"),
    )
    KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="level-group-kb", namespace=group_namespace.name),
    )
    organization_namespace_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="level-company-kb", namespace=organization_namespace.name
        ),
    )

    # Derive expectations from the registered classifier so the test checks the
    # filter contract rather than one deployment's level names.
    rows = (
        test_db.query(Kind.id, Kind.namespace)
        .filter(Kind.kind == "KnowledgeBase")
        .tuples()
        .all()
    )
    levels = catalog_providers.classify_catalog_levels(test_db, rows)
    expected_counts: dict[str, int] = {}
    for knowledge_base_id, _ in rows:
        level = levels[knowledge_base_id][0]
        expected_counts[level] = expected_counts.get(level, 0) + 1
    assert len(expected_counts) == 3
    company_level, company_organization = levels[organization_namespace_id]
    company_only = get_knowledge_catalog_response(
        test_db, owner.id, KnowledgeCatalogFilters(level=company_level, limit=1)
    )
    assert company_only.total == 1
    assert [item.name for item in company_only.items] == ["level-company-kb"]
    assert company_only.items[0].namespace_level == "organization"
    assert company_only.items[0].knowledge_level == company_level
    assert company_only.items[0].organization_name == company_organization
    assert company_only.level_counts == expected_counts

    continuation = get_knowledge_catalog_response(
        test_db,
        owner.id,
        KnowledgeCatalogFilters(limit=1, offset=1),
        include_counts=False,
    )
    assert continuation.total is None
    assert continuation.has_more
    assert continuation.space_counts == {}
    assert continuation.level_counts == {}
    ids = get_knowledge_catalog_response(
        test_db,
        owner.id,
        KnowledgeCatalogFilters(candidate_ids=(personal_id, -1)),
        ids_only=True,
    )
    assert ids.model_dump()["items"] == [{"id": personal_id}]

    personal_level = levels[personal_id][0]
    personal_only = get_knowledge_catalog_response(
        test_db,
        owner.id,
        KnowledgeCatalogFilters(keyword="level-", level=personal_level),
    )
    assert personal_only.total == 1
    assert personal_only.level_counts == expected_counts

    unknown_level = get_knowledge_catalog_response(
        test_db, owner.id, KnowledgeCatalogFilters(level="not-a-registered-level")
    )
    assert unknown_level.items == []
    assert unknown_level.total == 0
    assert unknown_level.has_more is False
    assert unknown_level.level_counts == expected_counts


@pytest.mark.unit
def test_catalog_code_availability_excludes_unauthorized_libraries_and_ignores_ui_filters(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "catalog-code-owner")
    other = _create_user(test_db, "catalog-code-viewer")
    for user, name, kb_type in (
        (owner, "A code wiki", "code_wiki"),
        (owner, "Newer document", "classic"),
        (other, "Another document", "classic"),
    ):
        test_db.add(
            Kind(
                kind="KnowledgeBase",
                name=name,
                namespace="default",
                user_id=user.id,
                is_active=True,
                json={"spec": {"name": name, "kbType": kb_type}},
            )
        )
    test_db.flush()

    first_page = get_knowledge_catalog_response(
        test_db,
        owner.id,
        KnowledgeCatalogFilters(
            limit=1, sort_by="name", include_code_availability=True
        ),
    )
    assert [item.name for item in first_page.items] == ["Newer document"]
    assert first_page.has_more is True
    assert first_page.has_code_knowledge_bases is True

    documents = get_knowledge_catalog_response(
        test_db,
        owner.id,
        KnowledgeCatalogFilters(
            keyword="document", category="document", include_code_availability=True
        ),
    )
    assert [item.name for item in documents.items] == ["Newer document"]
    assert documents.has_code_knowledge_bases is True

    inaccessible = get_knowledge_catalog_response(
        test_db,
        other.id,
        KnowledgeCatalogFilters(include_code_availability=True),
    )
    assert inaccessible.has_code_knowledge_bases is False
    disabled = get_knowledge_catalog_response(
        test_db,
        owner.id,
        KnowledgeCatalogFilters(include_code=False, include_code_availability=True),
    )
    assert disabled.has_code_knowledge_bases is False


@pytest.mark.unit
def test_catalog_providers_replace_access_binding_and_levels(
    test_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A deployment routes authorization, binding eligibility and levels itself."""
    owner = _create_user(test_db, "catalog-provider-owner")
    group_namespace = _create_namespace(test_db, owner, "catalog-provider-group")
    _add_member(test_db, group_namespace, owner, GroupRole.Owner, owner.id)
    for namespace, name in (
        ("default", "provider-personal"),
        (group_namespace.name, "provider-group-kb"),
    ):
        KnowledgeService.create_knowledge_base(
            test_db, owner.id, KnowledgeBaseCreate(name=name, namespace=namespace)
        )

    classified_batches = []

    def classify_company(
        db: Session, rows: list[tuple[int, str]]
    ) -> dict[int, tuple[str, str | None]]:
        classified_batches.append(len(rows))
        return {
            knowledge_base_id: ("company", "Weibo") for knowledge_base_id, _ in rows
        }

    monkeypatch.setattr(catalog_providers, "_level_classifier", classify_company)
    monkeypatch.setattr(
        catalog_providers, "_level_expression", lambda db: literal("company")
    )
    response = get_knowledge_catalog_response(
        test_db, owner.id, KnowledgeCatalogFilters(level="company", limit=1)
    )
    assert response.total == 2
    assert response.level_counts == {"company": 2}
    assert classified_batches == [1]
    assert response.items[0].knowledge_level == "company"
    assert response.items[0].organization_name == "Weibo"
    # The namespace level stays available for callers that group by space.
    assert response.items[0].namespace_level in {"personal", "group"}

    binding_calls: list[str] = []

    def resolve_all(
        db: Session,
        user_id: int,
        candidate_ids: tuple[int, ...],
        scope: ResourceScope,
        group_name: str | None,
    ) -> catalog_providers.CatalogAccess:
        return catalog_providers.CatalogAccess(
            query=db.query(Kind).filter(Kind.kind == "KnowledgeBase"),
            context=None,
            organization_names=frozenset(),
        )

    def deny_binding(db: Session, query, access, group_name: str):
        binding_calls.append(group_name)
        return query.filter(false())

    monkeypatch.setattr(catalog_providers, "_access_resolver", resolve_all)
    monkeypatch.setattr(catalog_providers, "_binding_group_filter", deny_binding)
    assert (
        list_knowledge_catalog(test_db, owner.id, KnowledgeCatalogFilters()).total == 2
    )
    bound = list_knowledge_catalog(
        test_db, owner.id, KnowledgeCatalogFilters(binding_group="any-group")
    )
    assert bound.total == 0
    assert binding_calls == ["any-group"]

    def deny_access(*args) -> catalog_providers.CatalogAccess:
        return catalog_providers.CatalogAccess(
            query=None, context=None, organization_names=frozenset()
        )

    monkeypatch.setattr(catalog_providers, "_access_resolver", deny_access)
    denied = get_knowledge_catalog_response(
        test_db, owner.id, KnowledgeCatalogFilters(level="company")
    )
    assert denied.items == []
    assert denied.total == 0
    assert denied.level_counts == {}


@pytest.mark.unit
def test_edit_direct_access_requirement_hides_kb_from_reporter(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "hidden-owner")
    reporter = _create_user(test_db, "hidden-reporter")
    namespace = _create_namespace(test_db, owner, "hidden-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, reporter, GroupRole.Reporter, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="hidden-kb",
            namespace=namespace.name,
            direct_access_requirement="edit",
        ),
    )

    knowledge_base, has_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        reporter.id,
    )
    listed_ids = {
        kb.id
        for kb in KnowledgeService.list_knowledge_bases(
            test_db,
            reporter.id,
            ResourceScope.ALL,
        )
    }

    assert knowledge_base is not None
    assert has_access is False
    assert knowledge_base_id not in listed_ids


@pytest.mark.unit
@pytest.mark.parametrize(
    ("requirement", "member_role", "expected_access"),
    [
        ("read", GroupRole.Reporter, True),
        ("edit", GroupRole.Reporter, False),
        ("edit", GroupRole.Developer, True),
    ],
)
def test_single_and_paginated_direct_access_policies_match(
    test_db: Session,
    requirement: str,
    member_role: GroupRole,
    expected_access: bool,
) -> None:
    suffix = f"{requirement}-{member_role.value}"
    owner = _create_user(test_db, f"policy-contract-owner-{suffix}")
    member = _create_user(test_db, f"policy-contract-member-{suffix}")
    namespace = _create_namespace(test_db, owner, f"policy-contract-{suffix}")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, member, member_role, owner.id)
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name=f"policy-contract-kb-{suffix}",
            namespace=namespace.name,
            direct_access_requirement=requirement,
        ),
    )

    _, single_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        member.id,
    )
    page, _ = KnowledgeService.list_knowledge_bases_paginated(
        test_db,
        member.id,
        ResourceScope.ALL,
    )

    assert single_access is expected_access
    assert (knowledge_base_id in {kb.id for kb in page}) is expected_access


@pytest.mark.unit
def test_task_binding_is_scoped_to_the_task(test_db: Session) -> None:
    owner = _create_user(test_db, "task-binding-owner")
    member = _create_user(test_db, "task-binding-member")
    outsider = _create_user(test_db, "task-binding-outsider")
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="task-binding-kb",
            direct_access_requirement="read",
        ),
    )
    task = TaskResource(
        user_id=member.id,
        kind="Task",
        name="task-binding-chat",
        namespace="default",
        json={
            "kind": "Task",
            "spec": {
                "is_group_chat": True,
                "knowledgeBaseRefs": [
                    {"id": knowledge_base_id, "name": "task-binding-kb"}
                ],
            },
        },
        is_active=TaskResource.STATE_ACTIVE,
        is_group_chat=True,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    _, single_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        member.id,
    )
    direct_ids = get_directly_accessible_knowledge_base_ids(
        test_db,
        user_id=member.id,
        candidate_ids=[knowledge_base_id],
    )
    acl_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=member.id,
        candidate_ids=[knowledge_base_id],
    )
    page, _ = KnowledgeService.list_knowledge_bases_paginated(
        test_db,
        member.id,
        ResourceScope.ALL,
    )
    legacy_list = KnowledgeService.list_knowledge_bases(
        test_db,
        member.id,
        ResourceScope.PERSONAL,
    )
    grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, member.id)
    task_service = TaskKnowledgeBaseService()
    member_task_ids = task_service.get_bound_knowledge_base_ids(
        test_db,
        task.id,
        user_id=member.id,
    )
    outsider_task_ids = task_service.get_bound_knowledge_base_ids(
        test_db,
        task.id,
        user_id=outsider.id,
    )

    assert single_access is False
    assert direct_ids == set()
    assert acl_ids == set()
    assert knowledge_base_id not in {kb.id for kb in page}
    assert knowledge_base_id not in {kb.id for kb in legacy_list}
    assert knowledge_base_id not in {kb.id for kb in grouped.personal.shared_with_me}
    assert member_task_ids == [knowledge_base_id]
    assert outsider_task_ids == []


@pytest.mark.unit
def test_acl_access_ignores_direct_visibility_requirement(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "agent-owner")
    reporter = _create_user(test_db, "agent-reporter")
    namespace = _create_namespace(test_db, owner, "agent-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, reporter, GroupRole.Reporter, owner.id)
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="agent-kb",
            namespace=namespace.name,
            direct_access_requirement="edit",
        ),
    )

    direct_ids = get_directly_accessible_knowledge_base_ids(
        test_db,
        user_id=reporter.id,
        candidate_ids=[knowledge_base_id],
    )
    acl_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=reporter.id,
        candidate_ids=[knowledge_base_id],
    )

    assert direct_ids == set()
    assert acl_ids == {knowledge_base_id}


@pytest.mark.unit
def test_acl_access_denies_restricted_group_member(test_db: Session) -> None:
    owner = _create_user(test_db, "restricted-group-owner")
    restricted = _create_user(test_db, "restricted-group-member")
    namespace = _create_namespace(test_db, owner, "restricted-agent-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(
        test_db,
        namespace,
        restricted,
        GroupRole.RestrictedAnalyst,
        owner.id,
    )
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="restricted-group-kb", namespace=namespace.name),
    )

    acl_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=restricted.id,
        candidate_ids=[knowledge_base_id],
    )

    assert acl_ids == set()


@pytest.mark.unit
def test_acl_access_denies_direct_restriction_over_other_grants(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "restricted-direct-owner")
    reporter = _create_user(test_db, "restricted-direct-member")
    namespace = _create_namespace(test_db, owner, "restricted-direct-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, reporter, GroupRole.Reporter, owner.id)
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="restricted-direct-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        reporter,
        ResourceRole.RestrictedAnalyst,
        owner.id,
    )

    acl_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=reporter.id,
        candidate_ids=[knowledge_base_id],
    )

    assert acl_ids == set()


@pytest.mark.unit
def test_acl_access_denies_legacy_restricted_member(test_db: Session) -> None:
    owner = _create_user(test_db, "legacy-restricted-owner")
    reporter = _create_user(test_db, "legacy-restricted-member")
    namespace = _create_namespace(test_db, owner, "legacy-restricted-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, reporter, GroupRole.Reporter, owner.id)
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="legacy-restricted-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        reporter,
        ResourceRole.RestrictedAnalyst,
        owner.id,
        status="APPROVED",
        resource_type="KNOWLEDGE_BASE",
    )

    acl_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=reporter.id,
        candidate_ids=[knowledge_base_id],
    )

    assert acl_ids == set()


@pytest.mark.unit
def test_acl_access_allows_legacy_reporter_member(test_db: Session) -> None:
    owner = _create_user(test_db, "legacy-reporter-owner")
    reporter = _create_user(test_db, "legacy-reporter-member")
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="legacy-reporter-kb",
            namespace="default",
            direct_access_requirement="edit",
        ),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        reporter,
        ResourceRole.Reporter,
        owner.id,
        status="APPROVED",
        resource_type="KNOWLEDGE_BASE",
    )

    acl_ids = get_acl_accessible_knowledge_base_ids(
        test_db,
        user_id=reporter.id,
        candidate_ids=[knowledge_base_id],
    )

    assert acl_ids == {knowledge_base_id}


@pytest.mark.unit
def test_updating_direct_access_requirement_immediately_hides_kb_from_reporter(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "updated-policy-owner")
    reporter = _create_user(test_db, "updated-policy-reporter")
    namespace = _create_namespace(test_db, owner, "updated-policy-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, reporter, GroupRole.Reporter, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="updated-policy-kb",
            namespace=namespace.name,
            direct_access_requirement="read",
        ),
    )

    _, initially_has_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        reporter.id,
    )
    assert initially_has_access is True

    updated = KnowledgeService.update_knowledge_base(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeBaseUpdate(direct_access_requirement="edit"),
    )

    assert updated is not None
    assert updated.json["spec"]["directAccessRequirement"] == "edit"
    _, updated_has_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        reporter.id,
    )
    paginated_ids, total = KnowledgeService.list_knowledge_bases_paginated(
        test_db,
        reporter.id,
        ResourceScope.ALL,
        offset=0,
        limit=50,
    )

    assert updated_has_access is False
    assert knowledge_base_id not in {kb.id for kb in paginated_ids}
    assert total == 0


@pytest.mark.unit
def test_share_info_remains_available_to_first_time_visitor(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "share-info-owner")
    visitor = _create_user(test_db, "share-info-visitor")
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="share-info-kb",
            direct_access_requirement="edit",
        ),
    )

    share_info = knowledge_share_service.get_kb_share_info(
        test_db,
        knowledge_base_id,
        visitor.id,
    )
    permission_sources = knowledge_share_service.get_my_permission_sources(
        test_db,
        knowledge_base_id,
        visitor.id,
    )

    assert share_info.name == "share-info-kb"
    assert share_info.my_permission.has_access is False
    assert permission_sources.has_access is False
    assert permission_sources.sources == []

    _add_kb_member(
        test_db,
        knowledge_base_id,
        visitor,
        ResourceRole.Reporter,
        owner.id,
    )

    reporter_share_info = knowledge_share_service.get_kb_share_info(
        test_db,
        knowledge_base_id,
        visitor.id,
    )
    reporter_permission_sources = knowledge_share_service.get_my_permission_sources(
        test_db,
        knowledge_base_id,
        visitor.id,
    )

    assert reporter_share_info.name == "share-info-kb"
    assert reporter_share_info.my_permission.has_access is False
    assert reporter_permission_sources.has_access is False
    assert reporter_permission_sources.effective_role == ResourceRole.Reporter.value


@pytest.mark.unit
def test_paginated_lists_do_not_materialize_all_entity_authorized_kbs(
    test_db: Session,
) -> None:
    user = _create_user(test_db, "permission-context-user")
    collect_external_roles = (
        knowledge_visibility_query.collect_external_entity_member_roles
    )

    with (
        patch.object(
            knowledge_visibility_query,
            "collect_entity_authorized_kbs",
        ) as collect_all,
        patch.object(
            knowledge_visibility_query,
            "collect_external_entity_member_roles",
            wraps=collect_external_roles,
        ) as collect_external,
    ):
        KnowledgeService.list_knowledge_bases_paginated(
            test_db,
            user.id,
            ResourceScope.ALL,
            offset=0,
            limit=50,
        )

    collect_all.assert_not_called()
    assert collect_external.call_count == 1

    with (
        patch.object(
            knowledge_visibility_query,
            "collect_entity_authorized_kbs",
        ) as collect_all,
        patch.object(
            knowledge_visibility_query,
            "collect_external_entity_member_roles",
            wraps=collect_external_roles,
        ) as collect_external,
    ):
        KnowledgeService.list_external_knowledge_bases(
            test_db,
            user_id=user.id,
            filters=KnowledgeCatalogFilters(scope=ResourceScope.ALL),
        )

    collect_all.assert_not_called()
    assert collect_external.call_count == 1


@pytest.mark.unit
def test_paginated_list_applies_namespace_entity_role_in_sql(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "entity-policy-owner")
    member = _create_user(test_db, "entity-policy-member")
    namespace = _create_namespace(test_db, owner, "entity-policy-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, member, GroupRole.Reporter, owner.id)
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="entity-policy-kb",
            direct_access_requirement="edit",
        ),
    )
    entity_member = ResourceMember.create(
        resource_type="KnowledgeBase",
        resource_id=knowledge_base_id,
        entity_type="namespace",
        entity_id=str(namespace.id),
        role=ResourceRole.Reporter.value,
        status=MemberStatus.APPROVED.value,
        invited_by_user_id=owner.id,
    )
    test_db.add(entity_member)
    test_db.commit()

    hidden, hidden_total = KnowledgeService.list_knowledge_bases_paginated(
        test_db,
        member.id,
        ResourceScope.ALL,
    )

    assert hidden_total == 0
    assert knowledge_base_id not in {kb.id for kb in hidden}

    entity_member.role = ResourceRole.Developer.value
    test_db.commit()
    visible, visible_total = KnowledgeService.list_knowledge_bases_paginated(
        test_db,
        member.id,
        ResourceScope.ALL,
    )

    assert visible_total == 1
    assert [kb.id for kb in visible] == [knowledge_base_id]


@pytest.mark.unit
def test_edit_direct_access_requirement_allows_developer(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "editable-owner")
    developer = _create_user(test_db, "editable-developer")
    namespace = _create_namespace(test_db, owner, "editable-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="editable-kb",
            namespace=namespace.name,
            direct_access_requirement="edit",
        ),
    )

    _, has_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        developer.id,
    )
    listed_ids = {
        kb.id
        for kb in KnowledgeService.list_knowledge_bases(
            test_db,
            developer.id,
            ResourceScope.ALL,
        )
    }

    assert has_access is True
    assert knowledge_base_id in listed_ids


@pytest.mark.unit
def test_unknown_direct_access_requirement_fails_closed(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "invalid-policy-owner")
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="invalid-policy-kb"),
    )
    knowledge_base = _get_kind(test_db, knowledge_base_id)
    knowledge_base.json["spec"]["directAccessRequirement"] = "unknown"
    test_db.commit()

    _, has_access = KnowledgeService.get_knowledge_base(
        test_db,
        knowledge_base_id,
        owner.id,
    )

    assert has_access is False


@pytest.mark.unit
def test_grouped_organization_returns_namespace_without_knowledge_bases(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "empty-org-owner")
    viewer = _create_user(test_db, "empty-org-viewer")
    namespace = _create_namespace(
        test_db,
        owner,
        "empty-org-space",
        level="organization",
    )
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, viewer, GroupRole.Developer, owner.id)

    grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, viewer.id)

    assert grouped.organization.namespace == namespace.name
    assert grouped.organization.display_name == namespace.display_name
    assert grouped.organization.kb_count == 0
    assert grouped.organization.knowledge_bases == []


@pytest.mark.unit
def test_explicitly_shared_organization_kb_stays_in_organization_grouping(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "org-share-owner")
    recipient = _create_user(test_db, "org-share-recipient")
    namespace = _create_namespace(
        test_db, owner, "org-shared-space", level="organization"
    )
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="org-shared-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        recipient,
        ResourceRole.Developer,
        owner.id,
    )

    grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, recipient.id)

    assert knowledge_base_id not in {kb.id for kb in grouped.personal.shared_with_me}
    org_kb = next(
        kb for kb in grouped.organization.knowledge_bases if kb.id == knowledge_base_id
    )
    assert org_kb.group_type == "organization"
    assert org_kb.my_role == ResourceRole.Developer.value


@pytest.mark.unit
def test_grouped_organization_kbs_resolve_role_per_namespace(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "org-role-owner")
    recipient = _create_user(test_db, "org-role-recipient")
    first_namespace = _create_namespace(
        test_db, owner, "org-role-space-a", level="organization"
    )
    second_namespace = _create_namespace(
        test_db, owner, "org-role-space-b", level="organization"
    )
    _add_member(test_db, first_namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, second_namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, first_namespace, recipient, GroupRole.Developer, owner.id)
    _add_member(test_db, second_namespace, recipient, GroupRole.Maintainer, owner.id)

    first_kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="org-role-kb-a", namespace=first_namespace.name),
    )
    second_kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="org-role-kb-b", namespace=second_namespace.name),
    )

    grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, recipient.id)
    org_kbs = {kb.id: kb for kb in grouped.organization.knowledge_bases}

    assert org_kbs[first_kb_id].my_role == ResourceRole.Developer.value
    assert org_kbs[second_kb_id].my_role == ResourceRole.Maintainer.value


@pytest.mark.unit
def test_grouped_organization_kbs_do_not_also_appear_in_groups(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "org-groups-owner")
    member = _create_user(test_db, "org-groups-member")
    namespace = _create_namespace(
        test_db, owner, "org-groups-space", level="organization"
    )
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, member, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="org-groups-kb", namespace=namespace.name),
    )

    grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, member.id)

    assert knowledge_base_id in {kb.id for kb in grouped.organization.knowledge_bases}
    assert knowledge_base_id not in {
        kb.id for group in grouped.groups for kb in group.knowledge_bases
    }


@pytest.mark.unit
def test_personal_grouped_excludes_shared_organization_kb(test_db: Session) -> None:
    owner = _create_user(test_db, "personal-org-owner")
    recipient = _create_user(test_db, "personal-org-recipient")
    namespace = _create_namespace(
        test_db, owner, "personal-org-space", level="organization"
    )
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="personal-org-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        recipient,
        ResourceRole.Developer,
        owner.id,
    )

    grouped = KnowledgeService.get_personal_knowledge_bases_grouped(
        test_db, recipient.id
    )

    assert knowledge_base_id not in {kb.id for kb in grouped["shared_with_me"]}


@pytest.mark.unit
def test_developer_cannot_update_someone_elses_namespace_kb(test_db: Session) -> None:
    owner = _create_user(test_db, "owner")
    developer = _create_user(test_db, "developer")
    namespace = _create_namespace(test_db, owner, "shared-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="owner-kb", namespace=namespace.name),
    )

    with pytest.raises(ValueError, match="permission"):
        KnowledgeService.update_knowledge_base(
            test_db,
            knowledge_base_id,
            developer.id,
            KnowledgeBaseUpdate(description="developer cannot edit this"),
        )


@pytest.mark.unit
def test_maintainer_can_delete_someone_elses_namespace_kb(test_db: Session) -> None:
    owner = _create_user(test_db, "owner")
    maintainer = _create_user(test_db, "maintainer")
    namespace = _create_namespace(test_db, owner, "team-delete-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, maintainer, GroupRole.Maintainer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="owner-kb", namespace=namespace.name),
    )

    assert KnowledgeService.delete_knowledge_base(
        test_db, knowledge_base_id, maintainer.id
    )


@pytest.mark.unit
def test_developer_can_add_document_to_owned_namespace_kb(test_db: Session) -> None:
    owner = _create_user(test_db, "owner")
    developer = _create_user(test_db, "developer")
    namespace = _create_namespace(test_db, owner, "docs-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        developer.id,
        KnowledgeBaseCreate(name="owned-kb", namespace=namespace.name),
    )

    document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        developer.id,
        KnowledgeDocumentCreate(
            name="release-notes",
            file_extension="md",
            file_size=12,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    assert document.kind_id == knowledge_base_id
    assert document.user_id == developer.id


@pytest.mark.unit
def test_developer_can_add_document_to_someone_elses_namespace_kb(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-upload-other")
    developer = _create_user(test_db, "developer-upload-other")
    namespace = _create_namespace(test_db, owner, "docs-shared-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )

    document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        developer.id,
        KnowledgeDocumentCreate(
            name="developer-upload",
            file_extension="md",
            file_size=24,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    assert document.kind_id == knowledge_base_id
    assert document.user_id == developer.id


@pytest.mark.unit
def test_namespace_developer_can_manage_shared_kb_documents(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-delete-other-doc")
    developer = _create_user(test_db, "developer-delete-other-doc")
    namespace = _create_namespace(test_db, owner, "docs-delete-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )
    owner_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            name="owner-doc",
            file_extension="md",
            file_size=32,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    result = KnowledgeService.delete_document(test_db, owner_document.id, developer.id)

    assert result.success is True
    assert result.kb_id == knowledge_base_id


@pytest.mark.unit
def test_developer_can_delete_own_namespace_document_in_shared_kb(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-delete-own-doc")
    developer = _create_user(test_db, "developer-delete-own-doc")
    namespace = _create_namespace(test_db, owner, "docs-delete-own-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, developer, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )
    developer_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        developer.id,
        KnowledgeDocumentCreate(
            name="developer-doc",
            file_extension="md",
            file_size=28,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    result = KnowledgeService.delete_document(
        test_db, developer_document.id, developer.id
    )

    assert result.success is True
    assert result.kb_id == knowledge_base_id


@pytest.mark.unit
def test_explicit_kb_maintainer_can_manage_group_kb_without_namespace_membership(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner")
    collaborator = _create_user(test_db, "kb-maintainer")
    namespace = _create_namespace(test_db, owner, "kb-shared-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        collaborator,
        ResourceRole.Maintainer,
        owner.id,
    )

    assert KnowledgeService.can_manage_knowledge_base(
        test_db, knowledge_base_id, collaborator.id
    )

    updated = KnowledgeService.update_knowledge_base(
        test_db,
        knowledge_base_id,
        collaborator.id,
        KnowledgeBaseUpdate(description="updated by explicit maintainer"),
    )
    assert updated is not None
    assert updated.json["spec"]["description"] == "updated by explicit maintainer"

    document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        collaborator.id,
        KnowledgeDocumentCreate(
            name="kb-maintainer-doc",
            file_extension="md",
            file_size=16,
            source_type=DocumentSourceType.TEXT,
        ),
    )
    assert document.kind_id == knowledge_base_id
    assert document.user_id == collaborator.id


@pytest.mark.unit
def test_explicit_kb_developer_cannot_manage_group_kb_owned_by_others(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner")
    collaborator = _create_user(test_db, "kb-developer")
    namespace = _create_namespace(test_db, owner, "kb-dev-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        collaborator,
        ResourceRole.Developer,
        owner.id,
    )

    assert not KnowledgeService.can_manage_knowledge_base(
        test_db, knowledge_base_id, collaborator.id
    )

    with pytest.raises(ValueError, match="permission"):
        KnowledgeService.update_knowledge_base(
            test_db,
            knowledge_base_id,
            collaborator.id,
            KnowledgeBaseUpdate(description="developer should not edit kb settings"),
        )


@pytest.mark.unit
def test_explicit_kb_developer_can_add_document_to_shared_kb(test_db: Session) -> None:
    owner = _create_user(test_db, "owner-kb-dev-upload")
    collaborator = _create_user(test_db, "kb-developer-upload")
    namespace = _create_namespace(test_db, owner, "kb-dev-upload-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        collaborator,
        ResourceRole.Developer,
        owner.id,
    )

    document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        collaborator.id,
        KnowledgeDocumentCreate(
            name="kb-dev-doc",
            file_extension="md",
            file_size=18,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    assert document.kind_id == knowledge_base_id
    assert document.user_id == collaborator.id


@pytest.mark.unit
def test_explicit_kb_developer_can_manage_shared_kb_documents(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-kb-dev-doc-delete")
    collaborator = _create_user(test_db, "kb-developer-doc-delete")
    namespace = _create_namespace(test_db, owner, "kb-dev-doc-delete-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        collaborator,
        ResourceRole.Developer,
        owner.id,
    )

    owner_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            name="owner-doc",
            file_extension="md",
            file_size=18,
            source_type=DocumentSourceType.TEXT,
        ),
    )
    collaborator_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        collaborator.id,
        KnowledgeDocumentCreate(
            name="collaborator-doc",
            file_extension="md",
            file_size=20,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    owner_delete_result = KnowledgeService.delete_document(
        test_db, owner_document.id, collaborator.id
    )
    assert owner_delete_result.success is True
    assert owner_delete_result.kb_id == knowledge_base_id

    result = KnowledgeService.delete_document(
        test_db, collaborator_document.id, collaborator.id
    )
    assert result.success is True


@pytest.mark.unit
def test_admin_can_manage_organization_knowledge_base_without_namespace_membership(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-org-admin")
    admin = _create_user(test_db, "admin-org-kb", role="admin")
    namespace = _create_namespace(
        test_db, owner, "admin-org-kb-space", level="organization"
    )
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="admin-managed-org-kb", namespace=namespace.name),
    )
    owner_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            name="owner-doc-for-org-admin",
            file_extension="md",
            file_size=21,
            source_type=DocumentSourceType.TEXT,
        ),
    )

    assert KnowledgeService.can_manage_knowledge_base(
        test_db, knowledge_base_id, admin.id
    )
    assert KnowledgeService.can_manage_knowledge_base_documents(
        test_db, knowledge_base_id, admin.id
    )
    assert KnowledgeService.can_manage_knowledge_document(
        test_db, knowledge_base_id, admin.id, owner_document.user_id
    )

    updated = KnowledgeService.update_knowledge_base(
        test_db,
        knowledge_base_id,
        admin.id,
        KnowledgeBaseUpdate(description="updated by admin"),
    )
    assert updated is not None
    assert updated.json["spec"]["description"] == "updated by admin"

    admin_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        admin.id,
        KnowledgeDocumentCreate(
            name="admin-uploaded-doc",
            file_extension="md",
            file_size=23,
            source_type=DocumentSourceType.TEXT,
        ),
    )
    assert admin_document.user_id == admin.id

    delete_result = KnowledgeService.delete_document(
        test_db, owner_document.id, admin.id
    )
    assert delete_result.success is True


@pytest.mark.unit
def test_developer_can_manage_document_area_but_not_kb_settings(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-folder-structure")
    developer = _create_user(test_db, "developer-folder-structure")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="folder-structure-kb", namespace="default"),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        developer,
        ResourceRole.Developer,
        owner.id,
    )

    assert KnowledgeService.can_manage_knowledge_base_documents(
        test_db, knowledge_base_id, developer.id
    )
    assert not KnowledgeService.can_manage_knowledge_base(
        test_db, knowledge_base_id, developer.id
    )
    assert KnowledgeService.can_manage_knowledge_document(
        test_db, knowledge_base_id, developer.id, owner.id
    )

    owner_document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            name="owner-owned-doc",
            file_extension="md",
            file_size=12,
            source_type=DocumentSourceType.TEXT,
        ),
    )
    delete_result = KnowledgeService.delete_document(
        test_db, owner_document.id, developer.id
    )
    assert delete_result.success is True

    owner_folder = KnowledgeFolderService.create_folder(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeFolderCreate(name="owner-folder", parent_id=0),
    )

    updated_folder = KnowledgeFolderService.update_folder(
        test_db,
        owner_folder.id,
        developer.id,
        KnowledgeFolderUpdate(name="renamed-by-developer"),
        knowledge_base_id=knowledge_base_id,
    )
    assert updated_folder.name == "renamed-by-developer"

    folder_delete_result = KnowledgeFolderService.delete_folder(
        test_db,
        owner_folder.id,
        developer.id,
        knowledge_base_id=knowledge_base_id,
    )
    assert folder_delete_result["deleted_folder_count"] == 1


@pytest.mark.unit
def test_org_admin_share_permission_matches_manage_permission(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "org-share-owner-admin")
    admin = _create_user(test_db, "org-share-admin", role="admin")
    namespace = _create_namespace(
        test_db, owner, "org-share-admin-space", level="organization"
    )
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="org-share-admin-kb", namespace=namespace.name),
    )

    assert knowledge_share_service.can_manage_permissions(
        test_db, knowledge_base_id, admin.id
    )

    my_permission = knowledge_share_service.get_my_permission(
        test_db, knowledge_base_id, admin.id
    )

    assert my_permission.has_access is True
    assert my_permission.is_creator is False
    assert my_permission.role == ResourceRole.Owner


@pytest.mark.unit
def test_admin_cannot_manage_regular_group_knowledge_base_without_membership(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-group-admin")
    admin = _create_user(test_db, "admin-group-kb", role="admin")
    namespace = _create_namespace(test_db, owner, "admin-kb-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="admin-managed-kb", namespace=namespace.name),
    )

    assert not KnowledgeService.can_manage_knowledge_base(
        test_db, knowledge_base_id, admin.id
    )
    assert not KnowledgeService.can_manage_knowledge_base_documents(
        test_db, knowledge_base_id, admin.id
    )
    assert not KnowledgeService.can_manage_knowledge_document(
        test_db, knowledge_base_id, admin.id, owner.id
    )

    assert (
        KnowledgeService.update_knowledge_base(
            test_db,
            knowledge_base_id,
            admin.id,
            KnowledgeBaseUpdate(description="updated by admin"),
        )
        is None
    )


@pytest.mark.unit
def test_namespace_maintainer_can_review_group_kb_pending_requests(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-pending-review")
    maintainer = _create_user(test_db, "maintainer-pending-review")
    requester = _create_user(test_db, "requester-pending-review")
    namespace = _create_namespace(test_db, owner, "pending-review-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, maintainer, GroupRole.Maintainer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="pending-review-kb", namespace=namespace.name),
    )
    _add_kb_member(
        test_db,
        knowledge_base_id,
        requester,
        ResourceRole.Reporter,
        owner.id,
        status=MemberStatus.PENDING.value,
    )

    assert knowledge_share_service.check_permission(
        test_db, knowledge_base_id, maintainer.id, ResourceRole.Maintainer
    )

    pending_requests = knowledge_share_service.get_pending_requests(
        test_db, knowledge_base_id, maintainer.id
    )
    assert pending_requests.total == 1
    assert pending_requests.requests[0].user_id == requester.id


@pytest.mark.unit
def test_owner_can_migrate_personal_knowledge_base_to_group(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-kb-migrate")
    namespace = _create_namespace(test_db, owner, "migrate-target-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="migrate-me", namespace="default"),
    )

    result = KnowledgeService.migrate_knowledge_base_to_group(
        test_db,
        knowledge_base_id,
        owner.id,
        namespace.name,
    )

    migrated_kb = _get_kind(test_db, knowledge_base_id)
    assert result["success"] is True
    assert result["new_namespace"] == namespace.name
    assert migrated_kb.namespace == namespace.name


@pytest.mark.unit
def test_migrating_a_code_wiki_retargets_its_scheduled_update(
    test_db: Session,
) -> None:
    from sqlalchemy.orm.attributes import flag_modified

    from app.schemas.knowledge import CodeWikiScheduledUpdateRequest
    from app.services.knowledge.code_wiki.scheduled_update import (
        configure_scheduled_update,
        scheduled_update_for,
    )

    owner = _create_user(test_db, "owner-code-wiki-migrate")
    namespace = _create_namespace(test_db, owner, "code-wiki-target-space")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="migrate-wiki", namespace="default"),
    )
    wiki = _get_kind(test_db, knowledge_base_id)
    wiki.json["spec"]["kbType"] = "code_wiki"
    flag_modified(wiki, "json")
    test_db.commit()
    plan = configure_scheduled_update(
        test_db,
        knowledge_base=wiki,
        data=CodeWikiScheduledUpdateRequest(
            enabled=False,
            cadence="daily",
            interval_days=1,
            weekday=0,
            hour=9,
            minute=0,
            timezone="Asia/Shanghai",
        ),
    )

    KnowledgeService.migrate_knowledge_base_to_group(
        test_db, knowledge_base_id, owner.id, namespace.name
    )

    migrated_wiki = _get_kind(test_db, knowledge_base_id)
    test_db.refresh(plan)
    assert scheduled_update_for(test_db, migrated_wiki).id == plan.id
    assert plan.namespace == namespace.name
    assert plan.json["spec"]["codeWikiRef"] == {
        "id": migrated_wiki.id,
        "name": migrated_wiki.name,
        "namespace": migrated_wiki.namespace,
        "userId": migrated_wiki.user_id,
    }


def _auth_header(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.unit
def test_migrate_endpoint_uses_extracted_module(
    test_client: TestClient,
    test_token: str,
) -> None:
    """Migration route is served by the extracted endpoint module."""
    migrate_response = KnowledgeBaseMigrateResponse(
        success=True,
        knowledge_base_id=123,
        old_namespace="default",
        new_namespace="group-target",
        message="Migrated",
    )

    with patch(
        "app.api.endpoints.knowledge_transfer.KnowledgeService.migrate_knowledge_base_to_group",
        return_value=migrate_response,
    ) as mock_migrate:
        response = test_client.post(
            "/api/knowledge-bases/123/migrate",
            json={"target_group_name": "group-target"},
            headers=_auth_header(test_token),
        )

    assert response.status_code == 200
    assert response.json()["new_namespace"] == "group-target"
    mock_migrate.assert_called_once()
    assert mock_migrate.call_args.kwargs["knowledge_base_id"] == 123
    assert mock_migrate.call_args.kwargs["target_group_name"] == "group-target"


@pytest.mark.unit
def test_namespace_display_name_syncs_after_rename(test_db: Session) -> None:
    """KB permission tab should show the latest namespace name, not stale snapshot."""
    from app.schemas.share import MemberRole

    owner = _create_user(test_db, "ns-rename-owner")
    namespace = _create_namespace(test_db, owner, "ns-rename-group")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    # Use a personal KB (namespace=default) so adding namespace permission
    # does not trigger the "own group" protection.
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="ns-rename-kb", namespace="default"),
    )

    # Add namespace permission with an old snapshot
    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(namespace.id),
        entity_display_name="OldSnapshotName",
    )

    # Rename the namespace
    namespace.display_name = "NewRenamedName"
    test_db.commit()

    # get_members should return the live name, not the snapshot
    members = knowledge_share_service.get_members(test_db, knowledge_base_id, owner.id)
    namespace_members = [m for m in members.members if m.entity_type == "namespace"]
    assert len(namespace_members) == 1
    assert namespace_members[0].display_name == "NewRenamedName"


@pytest.mark.unit
def test_namespace_snapshot_is_suppressed(test_db: Session) -> None:
    """add_member should ignore entity_display_name for namespace entries."""
    from app.schemas.share import MemberRole

    owner = _create_user(test_db, "ns-snapshot-owner")
    namespace = _create_namespace(test_db, owner, "ns-snapshot-group")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)

    # Use a personal KB (namespace=default) so adding namespace permission
    # does not trigger the "own group" protection.
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="ns-snapshot-kb", namespace="default"),
    )

    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(namespace.id),
        entity_display_name="ShouldBeIgnored",
    )

    member = (
        test_db.query(ResourceMember)
        .filter(
            ResourceMember.resource_type == "KnowledgeBase",
            ResourceMember.resource_id == knowledge_base_id,
            ResourceMember.entity_type == "namespace",
            ResourceMember.entity_id == str(namespace.id),
        )
        .first()
    )
    assert member is not None
    assert member.entity_display_name == ""


@pytest.mark.unit
def test_kb_shown_in_all_target_groups_via_namespace_entity(
    test_db: Session,
) -> None:
    """KB shared to multiple groups via namespace entity should appear in all target groups."""
    owner = _create_user(test_db, "multi-group-owner")
    group_a = _create_namespace(test_db, owner, "group-a")
    group_b = _create_namespace(test_db, owner, "group-b")
    member = _create_user(test_db, "multi-group-member")

    _add_member(test_db, group_a, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, group_b, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, group_a, member, GroupRole.Developer, owner.id)
    _add_member(test_db, group_b, member, GroupRole.Developer, owner.id)

    # Create a personal KB and share it to both groups via namespace entity
    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-to-both", namespace="default"),
    )

    from app.schemas.share import MemberRole

    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_a.id),
    )
    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_b.id),
    )

    grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, member.id)

    group_names_with_kb = {
        g.group_name
        for g in grouped.groups
        if any(kb.id == knowledge_base_id for kb in g.knowledge_bases)
    }
    assert "group-a" in group_names_with_kb
    assert "group-b" in group_names_with_kb

    secondary_only_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="shared-to-secondary", namespace="default"),
    )
    knowledge_share_service.add_member(
        test_db,
        resource_id=secondary_only_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_b.id),
    )
    for group, expected_ids in (
        (group_a, {knowledge_base_id}),
        (group_b, {knowledge_base_id, secondary_only_id}),
    ):
        page = list_knowledge_catalog(
            test_db,
            member.id,
            KnowledgeCatalogFilters(keyword="shared-to", binding_group=group.name),
        )
        assert {item.id for item in page.items} == expected_ids
        assert page.total == len(expected_ids)


@pytest.mark.unit
def test_get_user_kb_permission_merges_multiple_entity_roles(
    test_db: Session,
) -> None:
    """get_user_kb_permission should return the highest role across all entity sources."""
    owner = _create_user(test_db, "merge-owner")
    group_a = _create_namespace(test_db, owner, "merge-group-a")
    member = _create_user(test_db, "merge-member")

    _add_member(test_db, group_a, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, group_a, member, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="merge-kb", namespace="default"),
    )

    from app.schemas.share import MemberRole

    # Share with Reporter role via namespace entity
    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_a.id),
    )
    # Also share with Maintainer role via direct user entity
    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=member.id,
        role=MemberRole.Maintainer,
    )

    has_access, role, is_creator = knowledge_share_service.get_user_kb_permission(
        test_db, knowledge_base_id, member.id
    )

    assert has_access is True
    assert role == ResourceRole.Maintainer.value
    assert is_creator is False


@pytest.mark.unit
def test_permission_sources_consistent_with_user_kb_permission(
    test_db: Session,
) -> None:
    """get_my_permission_sources and get_user_kb_permission should return the same effective_role."""
    owner = _create_user(test_db, "consistent-owner")
    group_a = _create_namespace(test_db, owner, "consistent-group-a")
    member = _create_user(test_db, "consistent-member")

    _add_member(test_db, group_a, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, group_a, member, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="consistent-kb", namespace="default"),
    )

    from app.schemas.share import MemberRole

    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_a.id),
    )

    _, role_from_permission, _ = knowledge_share_service.get_user_kb_permission(
        test_db, knowledge_base_id, member.id
    )
    sources = knowledge_share_service.get_my_permission_sources(
        test_db, knowledge_base_id, member.id
    )

    assert role_from_permission == sources.effective_role


@pytest.mark.unit
def test_get_resource_checks_all_entity_records(
    test_db: Session,
) -> None:
    """_get_resource should check all entity records, not just the first one."""
    owner = _create_user(test_db, "resource-owner")
    group_a = _create_namespace(test_db, owner, "resource-group-a")
    group_b = _create_namespace(test_db, owner, "resource-group-b")
    member = _create_user(test_db, "resource-member")

    _add_member(test_db, group_a, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, group_b, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, group_b, member, GroupRole.Developer, owner.id)

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="resource-kb", namespace="default"),
    )

    from app.schemas.share import MemberRole

    # Member is NOT in group_a, but IS in group_b
    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_a.id),
    )
    knowledge_share_service.add_member(
        test_db,
        resource_id=knowledge_base_id,
        current_user_id=owner.id,
        target_user_id=0,
        role=MemberRole.Reporter,
        entity_type="namespace",
        entity_id=str(group_b.id),
    )

    # _get_resource should find the group_b match even if group_a was queried first
    kb = knowledge_share_service._get_resource(test_db, knowledge_base_id, member.id)
    assert kb is not None
    assert kb.id == knowledge_base_id


@pytest.mark.unit
def test_delete_knowledge_base_removes_owned_records(test_db: Session) -> None:
    """Deleting a knowledge base must also delete its folders and Artifacts."""
    owner = _create_user(test_db, "owner-kb-folder-cleanup")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-with-folders", namespace="default"),
    )

    # Create a root-level folder and a nested child folder inside the KB.
    root_folder = KnowledgeFolderService.create_folder(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeFolderCreate(name="root-folder", parent_id=0),
    )
    KnowledgeFolderService.create_folder(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeFolderCreate(name="child-folder", parent_id=root_folder.id),
    )

    # Verify folders exist before deletion.
    folder_count_before = (
        test_db.query(KnowledgeFolder)
        .filter(KnowledgeFolder.kind_id == knowledge_base_id)
        .count()
    )
    assert folder_count_before == 2

    test_db.add(
        KnowledgeArtifactRecord(
            artifact_id="artifact-kb-cleanup",
            knowledge_base_id=knowledge_base_id,
            artifact_type="briefing",
            title="待清理成果",
            status="succeeded",
            source_document_ids=[],
            generation_config={},
            user_id=owner.id,
        )
    )
    test_db.commit()

    # Delete the knowledge base (no documents, so deletion is allowed).
    deleted = KnowledgeService.delete_knowledge_base(
        test_db, knowledge_base_id, owner.id
    )
    assert deleted is True

    # All folders belonging to the deleted KB must be gone.
    folder_count_after = (
        test_db.query(KnowledgeFolder)
        .filter(KnowledgeFolder.kind_id == knowledge_base_id)
        .count()
    )
    assert (
        folder_count_after == 0
    ), f"Expected 0 folders after KB deletion, but found {folder_count_after} orphaned folder(s)"
    assert (
        test_db.query(KnowledgeArtifactRecord)
        .filter(KnowledgeArtifactRecord.knowledge_base_id == knowledge_base_id)
        .count()
        == 0
    )


@pytest.mark.unit
def test_create_folder_allows_up_to_four_levels_under_knowledge_base(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-kb-folder-depth-ok")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-folder-depth-ok", namespace="default"),
    )

    parent_id = 0
    for depth in range(4):
        folder = KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name=f"level-{depth + 1}", parent_id=parent_id),
        )
        parent_id = folder.id

    deepest_folder = KnowledgeFolderService.get_folder(test_db, parent_id, owner.id)
    assert deepest_folder.parent_id > 0


@pytest.mark.unit
def test_create_folder_rejects_fifth_folder_level_under_knowledge_base(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-kb-folder-depth-limit")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-folder-depth-limit", namespace="default"),
    )

    parent_id = 0
    for depth in range(4):
        folder = KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name=f"level-{depth + 1}", parent_id=parent_id),
        )
        parent_id = folder.id

    with pytest.raises(
        CustomHTTPException,
        match="maximum depth of 4 levels under a knowledge base",
    ):
        KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name="level-5", parent_id=parent_id),
        )


@pytest.mark.unit
def test_move_folder_rejects_subtree_that_would_exceed_depth_limit(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-kb-folder-move-depth")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-folder-move-depth", namespace="default"),
    )

    parent_id = 0
    for depth in range(4):
        folder = KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name=f"level-{depth + 1}", parent_id=parent_id),
        )
        parent_id = folder.id
    level4_id = parent_id

    move_root = KnowledgeFolderService.create_folder(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeFolderCreate(name="move-root", parent_id=0),
    )
    move_child = KnowledgeFolderService.create_folder(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeFolderCreate(name="move-child", parent_id=move_root.id),
    )

    with pytest.raises(
        CustomHTTPException,
        match="maximum depth of 4 levels under a knowledge base",
    ):
        KnowledgeFolderService.update_folder(
            test_db,
            move_root.id,
            owner.id,
            KnowledgeFolderUpdate(parent_id=level4_id),
            knowledge_base_id=knowledge_base_id,
        )

    refreshed_child = KnowledgeFolderService.get_folder(
        test_db, move_child.id, owner.id
    )
    assert refreshed_child.parent_id == move_root.id


@pytest.mark.unit
def test_create_document_allows_target_folder_at_depth_four(test_db: Session) -> None:
    owner = _create_user(test_db, "owner-kb-document-depth-allowed")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-document-depth-allowed", namespace="default"),
    )

    parent_id = 0
    for depth in range(4):
        folder = KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name=f"level-{depth + 1}", parent_id=parent_id),
        )
        parent_id = folder.id

    document = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            attachment_id=0,
            name="doc.md",
            file_extension="md",
            file_size=10,
            folder_id=parent_id,
            source_type=DocumentSourceType.TEXT,
            source_config={},
        ),
    )
    assert document.folder_id == parent_id


@pytest.mark.unit
def test_move_document_allows_target_folder_at_depth_four(test_db: Session) -> None:
    owner = _create_user(test_db, "owner-kb-move-document-depth-allowed")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-move-document-depth-allowed", namespace="default"),
    )

    parent_id = 0
    for depth in range(4):
        folder = KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name=f"level-{depth + 1}", parent_id=parent_id),
        )
        parent_id = folder.id

    doc = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            attachment_id=0,
            name="doc-root.md",
            file_extension="md",
            file_size=10,
            folder_id=0,
            source_type=DocumentSourceType.TEXT,
            source_config={},
        ),
    )

    moved = KnowledgeFolderService.move_document(test_db, doc.id, parent_id, owner.id)
    assert moved.folder_id == parent_id


@pytest.mark.unit
def test_document_operations_reject_target_folder_beyond_depth_four(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner-kb-document-depth-too-deep")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-document-depth-too-deep", namespace="default"),
    )

    parent_id = 0
    for depth in range(4):
        folder = KnowledgeFolderService.create_folder(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeFolderCreate(name=f"level-{depth + 1}", parent_id=parent_id),
        )
        parent_id = folder.id

    # Simulate legacy dirty data created before the new depth rule existed.
    too_deep_folder = KnowledgeFolder(
        kind_id=knowledge_base_id,
        parent_id=parent_id,
        name="level-5-legacy",
    )
    test_db.add(too_deep_folder)
    test_db.commit()
    test_db.refresh(too_deep_folder)

    with pytest.raises(
        CustomHTTPException,
        match="Documents can only be placed within the 4th folder level",
    ):
        KnowledgeService.create_document(
            test_db,
            knowledge_base_id,
            owner.id,
            KnowledgeDocumentCreate(
                attachment_id=0,
                name="too-deep-doc.md",
                file_extension="md",
                file_size=10,
                folder_id=too_deep_folder.id,
                source_type=DocumentSourceType.TEXT,
                source_config={},
            ),
        )

    doc = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            attachment_id=0,
            name="root-doc.md",
            file_extension="md",
            file_size=10,
            folder_id=0,
            source_type=DocumentSourceType.TEXT,
            source_config={},
        ),
    )

    with pytest.raises(
        CustomHTTPException,
        match="Documents can only be placed within the 4th folder level",
    ):
        KnowledgeFolderService.move_document(
            test_db, doc.id, too_deep_folder.id, owner.id
        )


@pytest.mark.unit
def test_batch_move_documents_uses_bulk_update(test_db: Session) -> None:
    owner = _create_user(test_db, "owner-kb-batch-move-bulk")

    knowledge_base_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="kb-batch-move-bulk", namespace="default"),
    )
    target_folder = KnowledgeFolderService.create_folder(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeFolderCreate(name="target", parent_id=0),
    )
    doc1 = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            attachment_id=0,
            name="batch-doc-1.md",
            file_extension="md",
            file_size=10,
            folder_id=0,
            source_type=DocumentSourceType.TEXT,
            source_config={},
        ),
    )
    doc2 = KnowledgeService.create_document(
        test_db,
        knowledge_base_id,
        owner.id,
        KnowledgeDocumentCreate(
            attachment_id=0,
            name="batch-doc-2.md",
            file_extension="md",
            file_size=10,
            folder_id=0,
            source_type=DocumentSourceType.TEXT,
            source_config={},
        ),
    )

    with patch.object(
        KnowledgeFolderService,
        "move_document",
        side_effect=AssertionError("batch move must not call per-document move"),
    ):
        result = KnowledgeFolderService.batch_move_documents(
            test_db, [doc1.id, doc2.id], target_folder.id, owner.id
        )

    assert result.success_count == 2
    assert result.failed_ids == []
    test_db.expire_all()
    moved_folder_ids = {
        row.folder_id
        for row in test_db.query(KnowledgeDocument)
        .filter(KnowledgeDocument.id.in_([doc1.id, doc2.id]))
        .all()
    }
    assert moved_folder_ids == {target_folder.id}
