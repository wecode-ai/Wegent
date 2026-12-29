# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Keep the shared grouped API independent of knowledge-page navigation."""

import pytest
from sqlalchemy.orm import Session

from app.models.resource_member import ResourceRole
from app.schemas.knowledge import (
    AllGroupedKnowledgeResponse,
    KnowledgeBaseCreate,
    KnowledgeBaseWithGroupInfo,
)
from app.schemas.namespace import GroupRole
from app.services.knowledge.knowledge_service import KnowledgeService
from tests.services.knowledge.test_namespace_knowledge_permissions import (
    _add_kb_member,
    _add_member,
    _create_namespace,
    _create_user,
)


@pytest.mark.unit
def test_creator_team_library_stays_in_its_native_group(test_db: Session) -> None:
    owner = _create_user(test_db, "namespace-owner")
    creator = _create_user(test_db, "library-creator")
    namespace = _create_namespace(test_db, owner, "team-source")
    _add_member(test_db, namespace, owner, GroupRole.Owner, owner.id)
    _add_member(test_db, namespace, creator, GroupRole.Developer, owner.id)
    kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        creator.id,
        KnowledgeBaseCreate(name="team-library", namespace=namespace.name),
    )

    response = KnowledgeService.get_all_knowledge_bases_grouped(test_db, creator.id)

    assert kb_id not in {row.id for row in response.personal.created_by_me}
    group = next(
        group for group in response.groups if group.group_name == namespace.name
    )
    row = next(row for row in group.knowledge_bases if row.id == kb_id)
    assert row.namespace == namespace.name
    assert row.user_id == creator.id
    assert row.my_role == "Developer"
    assert "namespace_level" not in row.model_dump()
    assert "namespace_display_name" not in row.model_dump()


def _rows(response: AllGroupedKnowledgeResponse) -> list[KnowledgeBaseWithGroupInfo]:
    return [
        *response.personal.created_by_me,
        *response.personal.shared_with_me,
        *(kb for group in response.groups for kb in group.knowledge_bases),
        *response.organization.knowledge_bases,
    ]


@pytest.mark.unit
def test_direct_access_gate_still_excludes_reader_and_explicit_denial(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "owner")
    viewer = _create_user(test_db, "viewer")
    kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(name="restricted", direct_access_requirement="edit"),
    )
    member = _add_kb_member(test_db, kb_id, viewer, ResourceRole.Reporter, owner.id)
    assert kb_id not in {
        row.id
        for row in _rows(
            KnowledgeService.get_all_knowledge_bases_grouped(test_db, viewer.id)
        )
    }
    member.role = ResourceRole.RestrictedAnalyst.value
    test_db.commit()
    assert kb_id not in {
        row.id
        for row in _rows(
            KnowledgeService.get_all_knowledge_bases_grouped(test_db, viewer.id)
        )
    }


@pytest.mark.unit
def test_grouped_navigation_inherits_only_visible_libraries(test_db: Session) -> None:
    owner = _create_user(test_db, "owner")
    viewer = _create_user(test_db, "viewer")
    parent = _create_namespace(test_db, owner, "team")
    middle = _create_namespace(test_db, owner, "team/sub")
    child = _create_namespace(test_db, owner, "team/sub/docs")
    _add_member(test_db, parent, owner, GroupRole.Owner, owner.id)
    membership = _add_member(test_db, parent, viewer, GroupRole.Reporter, owner.id)
    visible = KnowledgeService.create_knowledge_base(
        test_db, owner.id, KnowledgeBaseCreate(name="guide", namespace=child.name)
    )
    restricted = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate(
            name="private", namespace=middle.name, direct_access_requirement="edit"
        ),
    )

    assert KnowledgeService.get_knowledge_base(test_db, visible, viewer.id)[1]
    assert not KnowledgeService.get_knowledge_base(test_db, restricted, viewer.id)[1]
    response = KnowledgeService.get_all_knowledge_bases_grouped(test_db, viewer.id)
    groups = {group.group_name: group.knowledge_bases for group in response.groups}
    assert set(groups) == {parent.name, child.name}
    assert groups[parent.name] == []
    assert [(kb.id, kb.my_role) for kb in groups[child.name]] == [(visible, "Reporter")]

    test_db.delete(membership)
    test_db.commit()
    revoked = KnowledgeService.get_all_knowledge_bases_grouped(test_db, viewer.id)
    assert not _rows(revoked)
    assert not KnowledgeService.get_knowledge_base(test_db, visible, viewer.id)[1]
