"""Library levels reflect current grants without changing native ownership."""

from typing import Any

import pytest
from sqlalchemy import event
from sqlalchemy.engine import Connection, ExecutionContext
from sqlalchemy.orm import Session

from app.api.endpoints.admin.users import delete_user
from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember, ResourceRole
from app.schemas.knowledge import KnowledgeBaseCreate
from app.schemas.namespace import GroupRole
from app.services.group_service import delete_group
from app.services.knowledge.knowledge_service import KnowledgeService
from tests.services.knowledge.test_namespace_knowledge_permissions import (
    _add_kb_member,
    _add_member,
    _create_namespace,
    _create_user,
)


def test_personal_level_follows_grants_and_revocation(test_db: Session) -> None:
    owner = _create_user(test_db, "level-owner")
    recipient = _create_user(test_db, "level-recipient")
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, owner.id, KnowledgeBaseCreate.model_validate({"name": "level-library"})
    )

    def listed() -> dict[str, Any]:
        response = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
        return next(
            kb.model_dump() for kb in response.personal.created_by_me if kb.id == kb_id
        )

    assert listed()["knowledge_level"] == "personal"

    grant = _add_kb_member(test_db, kb_id, recipient, ResourceRole.Reporter, owner.id)
    assert listed()["knowledge_level"] == "organization"
    assert listed()["organization_name"] is None
    shared = KnowledgeService.get_all_knowledge_bases_grouped(test_db, recipient.id)
    assert shared.personal.shared_with_me[0].knowledge_level == "organization"
    test_db.delete(grant)
    test_db.commit()
    assert listed()["knowledge_level"] == "personal"


@pytest.mark.asyncio
async def test_personal_level_returns_after_last_recipient_is_deleted(
    test_db: Session,
) -> None:
    admin = _create_user(test_db, "deletion-admin", role="admin")
    owner = _create_user(test_db, "library-owner")
    first = _create_user(test_db, "first-recipient")
    last = _create_user(test_db, "last-recipient")
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, owner.id, KnowledgeBaseCreate(name="recipient-deletion")
    )
    for recipient in (first, last):
        _add_kb_member(test_db, kb_id, recipient, ResourceRole.Reporter, owner.id)

    def level() -> str | None:
        grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
        [library] = grouped.personal.created_by_me
        assert library.id == kb_id
        assert library.namespace == "default"
        return library.knowledge_level

    assert level() == "organization"
    await delete_user(user_id=first.id, db=test_db, current_user=admin)
    assert level() == "organization"
    await delete_user(user_id=last.id, db=test_db, current_user=admin)
    assert level() == "personal"


@pytest.mark.parametrize(
    ("status", "recipient_type", "role", "level"),
    [
        ("pending", "user", "Reporter", "personal"),
        ("rejected", "user", "Reporter", "personal"),
        ("approved", "self", "Owner", "personal"),
        ("approved", "namespace", "Reporter", "personal"),
        ("approved", "user", "RestrictedAnalyst", "organization"),
        ("APPROVED", "user", "Reporter", "organization"),
    ],
)
@pytest.mark.parametrize("requirement", ["read", "edit"])
def test_personal_level_counts_only_current_external_grants(
    test_db: Session,
    status: str,
    recipient_type: str,
    role: str,
    level: str,
    requirement: str,
) -> None:
    from app.services.knowledge.classification import effective_read_shares

    owner = _create_user(test_db, "grant-owner")
    recipient_id = "999"  # Missing namespace
    if recipient_type == "user":
        recipient_id = str(_create_user(test_db, "grant-recipient").id)
    elif recipient_type == "self":
        recipient_id = str(owner.id)
    kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate.model_validate(
            {"name": "grant-library", "direct_access_requirement": requirement}
        ),
    )
    test_db.add(
        ResourceMember(
            resource_type="KnowledgeBase",
            resource_id=kb_id,
            entity_type="user" if recipient_type == "self" else recipient_type,
            entity_id=recipient_id,
            role=role,
            status=status,
        )
    )
    test_db.commit()

    result = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)

    assert result.personal.created_by_me[0].knowledge_level == level
    assert result.personal.created_by_me[0].organization_name is None
    assert effective_read_shares(test_db, [kb_id])[kb_id] is (level == "organization")


@pytest.mark.asyncio
async def test_deleted_and_inactive_recipients_do_not_keep_a_library_shared(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "sharing-owner")
    team = _create_namespace(test_db, owner, "recipient-team")
    _add_member(test_db, team, owner, GroupRole.Owner, owner.id)
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, owner.id, KnowledgeBaseCreate(name="team-share")
    )
    grant = ResourceMember(
        resource_type="KnowledgeBase",
        resource_id=kb_id,
        entity_type="namespace",
        entity_id=str(team.id),
        role="Reporter",
        status="approved",
    )
    test_db.add(grant)
    test_db.commit()

    def level() -> str | None:
        grouped = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
        return grouped.personal.created_by_me[0].knowledge_level

    assert level() == "organization"
    grant.entity_id = f"{team.id}bad"
    test_db.commit()
    assert level() == "personal"
    grant.entity_id = str(team.id)
    team.is_active = False
    test_db.commit()
    assert level() == "personal"
    team.is_active = True
    test_db.commit()
    assert level() == "organization"
    admin = _create_user(test_db, "team-deletion-admin", role="admin")
    recipient = _create_user(test_db, "team-share-recipient")
    _add_kb_member(test_db, kb_id, recipient, ResourceRole.Reporter, owner.id)
    await delete_user(user_id=recipient.id, db=test_db, current_user=admin)
    assert level() == "organization"
    delete_group(test_db, team.name, owner.id)
    assert level() == "personal"
    recipient = _create_user(test_db, "other-recipient")
    _add_kb_member(test_db, kb_id, recipient, ResourceRole.Reporter, owner.id)
    assert level() == "organization"


@pytest.mark.parametrize(
    ("display_name", "expected_name"),
    [("HR", "HR"), (None, "origin-hr"), ("", "origin-hr")],
)
def test_organization_names_follow_native_space_in_every_copy(
    test_db: Session, display_name: str | None, expected_name: str
) -> None:
    owner = _create_user(test_db, "space-owner")
    origin = _create_namespace(test_db, owner, "origin-hr")
    test_db.query(Namespace).filter_by(id=origin.id).update(
        {Namespace.display_name: display_name}
    )
    recipient = _create_namespace(test_db, owner, "receiving-team")
    company = _create_namespace(test_db, owner, "company", level="organization")
    for space in [origin, recipient, company]:
        _add_member(test_db, space, owner, GroupRole.Owner, owner.id)
    private_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate.model_validate({"name": "shared-personal"}),
    )
    group_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate.model_validate(
            {"name": "hr-library", "namespace": origin.name}
        ),
    )
    company_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate.model_validate(
            {"name": "company-library", "namespace": company.name}
        ),
    )
    for kb_id in [private_id, group_id]:
        test_db.add(
            ResourceMember(
                resource_type="KnowledgeBase",
                resource_id=kb_id,
                entity_type="namespace",
                entity_id=str(recipient.id),
                role="Reporter",
                status="approved",
            )
        )
    test_db.commit()

    outsider = _create_user(test_db, "outside-recipient")
    _add_kb_member(test_db, group_id, outsider, ResourceRole.Reporter, owner.id)
    received = KnowledgeService.get_all_knowledge_bases_grouped(test_db, outsider.id)
    [shared] = received.personal.shared_with_me
    assert shared.id == group_id
    assert shared.source_group == expected_name
    assert [
        s.name for s in shared.shared_from_sources if s.source_type == "entity"
    ] == [expected_name]

    result = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
    rows = [
        *result.personal.created_by_me,
        *result.personal.shared_with_me,
        *(row for group in result.groups for row in group.knowledge_bases),
        *result.organization.knowledge_bases,
    ]
    expected = {
        private_id: ("organization", None),
        group_id: ("organization", expected_name),
        company_id: ("company", None),
    }
    assert [row.id for row in result.personal.created_by_me] == [private_id]
    by_group = {
        g.group_name: {kb.id for kb in g.knowledge_bases} for g in result.groups
    }
    assert by_group[origin.name] == {group_id}
    assert by_group[recipient.name] == {private_id, group_id}
    assert set(expected) == {row.id for row in rows}
    for row in rows:
        assert (row.knowledge_level, row.organization_name) == expected[row.id]


def test_failed_share_lookup_keeps_personal_namespace_unclassified(
    test_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    owner = _create_user(test_db, "unclassified-owner")
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, owner.id, KnowledgeBaseCreate(name="unclassified")
    )

    def unavailable(*args: Any) -> None:
        raise RuntimeError("share metadata unavailable")

    monkeypatch.setattr(
        "app.services.knowledge.classification._share_roles", unavailable
    )
    result = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
    [library] = result.personal.created_by_me
    assert library.id == kb_id
    assert library.namespace == "default"
    assert library.knowledge_level is None


@pytest.mark.parametrize("spaces", [0, 1, 11])
def test_level_query_count_does_not_grow_with_libraries(
    test_db: Session,
    spaces: int,
) -> None:
    owner = _create_user(test_db, "batch-level-owner")
    namespace = "default"
    if spaces:
        space = _create_namespace(test_db, owner, "batch-company", level="organization")
        _add_member(test_db, space, owner, GroupRole.Owner, owner.id)
        namespace = space.name
    KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate.model_validate(
            {"name": "initial-library", "namespace": namespace}
        ),
    )
    statements: list[str] = []

    def capture(
        _conn: Connection,
        _cursor: Any,
        statement: str,
        _parameters: Any,
        _context: ExecutionContext,
        _executemany: bool,
    ) -> None:
        statements.append(statement)

    engine = test_db.get_bind()
    event.listen(engine, "before_cursor_execute", capture)
    try:
        KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
        initial_count = len(statements)
        for index in range(10):
            if spaces > 1:
                space = _create_namespace(
                    test_db, owner, f"company-{index}", level="organization"
                )
                _add_member(test_db, space, owner, GroupRole.Owner, owner.id)
                namespace = space.name
            KnowledgeService.create_knowledge_base(
                test_db,
                owner.id,
                KnowledgeBaseCreate.model_validate(
                    {"name": f"batch-library-{index}", "namespace": namespace}
                ),
            )
        statements.clear()
        response = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)
        assert len(statements) <= initial_count
        rows = (
            response.organization.knowledge_bases
            if spaces
            else response.personal.created_by_me
        )
        assert len(rows) == 11
        assert all(
            kb.knowledge_level == ("company" if spaces else "personal") for kb in rows
        )
    finally:
        event.remove(engine, "before_cursor_execute", capture)


def test_company_space_level_is_independent_of_opening_requirement(
    test_db: Session,
) -> None:
    owner = _create_user(test_db, "restricted-company-owner")
    company = _create_namespace(
        test_db, owner, "restricted-company", level="organization"
    )
    _add_member(test_db, company, owner, GroupRole.Owner, owner.id)
    kb_id = KnowledgeService.create_knowledge_base(
        test_db,
        owner.id,
        KnowledgeBaseCreate.model_validate(
            {
                "name": "editors-only",
                "namespace": company.name,
                "direct_access_requirement": "edit",
            }
        ),
    )

    result = KnowledgeService.get_all_knowledge_bases_grouped(test_db, owner.id)

    library = next(kb for kb in result.organization.knowledge_bases if kb.id == kb_id)
    assert library.knowledge_level == "company"
    assert library.organization_name is None
