# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Default-library bindings use real resources, membership and persistence."""

from datetime import datetime
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import event

import app.services.share  # noqa: F401 - register the native namespace resolver
from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember
from app.schemas.bot import BotCreate, BotUpdate
from app.services.adapters.bot_kinds import BotKindsService
from app.services.knowledge.knowledge_access_policy import (
    can_directly_access_knowledge_base,
    default_knowledge_base_binding_error,
)


@pytest.fixture
def bindings(test_db, test_user, test_admin_user):
    viewer = test_user
    group = Namespace(name="platform", owner_user_id=test_admin_user.id, is_active=True)
    org = Namespace(
        name="company",
        owner_user_id=test_admin_user.id,
        level="organization",
        is_active=True,
    )
    test_db.add_all([group, org])
    test_db.flush()
    test_db.add(
        ResourceMember(
            resource_type="Namespace",
            resource_id=group.id,
            entity_type="user",
            entity_id=str(viewer.id),
            role="Developer",
            status="approved",
        )
    )
    libraries = [
        Kind(
            kind="KnowledgeBase",
            name=f"docs-{i}",
            namespace="default",
            user_id=viewer.id,
            is_active=True,
            json={"spec": {"directAccessRequirement": "read"}},
        )
        for i in range(4)
    ]
    test_db.add_all(libraries)
    test_db.flush()
    libraries[1].namespace = group.name
    libraries[2].namespace = org.name
    libraries[3].user_id = test_admin_user.id
    test_db.add(
        ResourceMember(
            resource_type="KnowledgeBase",
            resource_id=libraries[3].id,
            entity_type="namespace",
            entity_id=str(group.id),
            role="Reporter",
            status="approved",
        )
    )
    shell = Kind(
        kind="Shell",
        name="binding-shell",
        namespace="default",
        user_id=0,
        is_active=True,
        json={
            "metadata": {"name": "binding-shell", "namespace": "default"},
            "spec": {"shellType": "Chat"},
        },
    )
    test_db.add(shell)
    test_db.flush()
    return viewer, libraries, shell


def create_bot(db, viewer, shell, refs=None, namespace="default", name="kb-bot"):
    return BotKindsService(Kind).create_with_user(
        db,
        user_id=viewer.id,
        obj_in=BotCreate(
            name=name,
            shell_name=shell.name,
            agent_config={},
            namespace=namespace,
            default_knowledge_base_refs=refs,
        ),
    )


def test_bot_create_schema_preserves_default_knowledge_base_refs():
    payload = BotCreate(
        name="kb-bot",
        shell_name="ClaudeCode",
        agent_config={"bind_model": "gpt-4.1", "bind_model_type": "public"},
        default_knowledge_base_refs=[{"id": 101, "name": "Product Docs"}],
    )
    assert payload.model_dump()["default_knowledge_base_refs"] == [
        {"id": 101, "name": "Product Docs"}
    ]


def test_default_knowledge_base_binding_requires_direct_access(test_db, bindings):
    viewer, libraries, shell = bindings
    kb = libraries[0]
    test_db.add(
        ResourceMember(
            resource_type="KnowledgeBase",
            resource_id=kb.id,
            entity_type="user",
            entity_id=str(viewer.id),
            role="RestrictedAnalyst",
            status="approved",
        )
    )
    test_db.flush()
    with pytest.raises(HTTPException, match="not directly accessible") as failure:
        create_bot(test_db, viewer, shell, [{"id": kb.id, "name": "Hidden Docs"}])
    assert failure.value.status_code == 400


def test_create_with_user_writes_default_knowledge_bases_into_ghost_spec(
    test_db, bindings
):
    viewer, libraries, shell = bindings
    refs = [{"id": libraries[0].id, "name": "Product Docs"}]
    result = create_bot(test_db, viewer, shell, refs)
    ghost = (
        test_db.query(Kind)
        .filter_by(
            kind="Ghost", name="kb-bot-ghost", user_id=viewer.id, namespace="default"
        )
        .one()
    )
    assert ghost.json["spec"]["defaultKnowledgeBaseRefs"] == refs
    assert result["default_knowledge_base_refs"] == refs


def test_update_with_user_writes_default_knowledge_bases_into_ghost_spec(
    test_db, bindings
):
    viewer, libraries, shell = bindings
    result = create_bot(test_db, viewer, shell)
    refs = [{"id": libraries[0].id, "name": "Product Docs"}]
    updated = BotKindsService(Kind).update_with_user(
        test_db,
        bot_id=result["id"],
        obj_in=BotUpdate(default_knowledge_base_refs=refs),
        user_id=viewer.id,
    )
    ghost = (
        test_db.query(Kind)
        .filter_by(
            kind="Ghost", name="kb-bot-ghost", user_id=viewer.id, namespace="default"
        )
        .one()
    )
    assert ghost.json["spec"]["defaultKnowledgeBaseRefs"] == refs
    assert updated["default_knowledge_base_refs"] == refs


@pytest.mark.parametrize("operation", ["create", "update"])
def test_group_bots_reject_non_group_knowledge_bases(test_db, bindings, operation):
    viewer, libraries, shell = bindings
    refs = [{"id": libraries[0].id, "name": "Personal Docs"}]
    with pytest.raises(HTTPException) as failure:
        if operation == "create":
            create_bot(test_db, viewer, shell, refs, namespace="platform")
        else:
            result = create_bot(test_db, viewer, shell, namespace="platform")
            BotKindsService(Kind).update_with_user(
                test_db,
                bot_id=result["id"],
                obj_in=BotUpdate(default_knowledge_base_refs=refs),
                user_id=viewer.id,
            )
    assert failure.value.status_code == 400
    assert "current group or the organization" in failure.value.detail


@pytest.mark.parametrize("source", [1, 2, 3])
def test_group_bot_accepts_native_organization_and_shared_into_group(
    test_db, bindings, source
):
    viewer, libraries, shell = bindings
    refs = [{"id": libraries[source].id, "name": "Allowed Docs"}]
    result = create_bot(test_db, viewer, shell, refs, namespace="platform")
    assert result["default_knowledge_base_refs"] == refs


def test_direct_access_denial_keeps_priority_over_group_placement(test_db, bindings):
    viewer, libraries, shell = bindings
    test_db.add(
        ResourceMember(
            resource_type="KnowledgeBase",
            resource_id=libraries[1].id,
            entity_type="user",
            entity_id=str(viewer.id),
            role="RestrictedAnalyst",
            status="approved",
        )
    )
    test_db.flush()
    refs = [{"id": kb.id, "name": "Selected"} for kb in libraries[:2]]
    with pytest.raises(HTTPException) as failure:
        create_bot(test_db, viewer, shell, refs, namespace="platform")
    assert failure.value.status_code == 400
    assert failure.value.detail == "Default knowledge bases are not directly accessible"


def test_convert_to_bot_dict_exposes_default_knowledge_base_refs():
    service = BotKindsService(Kind)

    bot = Mock(spec=Kind)
    bot.id = 7
    bot.user_id = 3
    bot.name = "kb-bot"
    bot.namespace = "default"
    bot.is_active = True
    bot.created_at = datetime.now()
    bot.updated_at = datetime.now()
    bot.json = {
        "kind": "Bot",
        "apiVersion": "agent.wecode.io/v1",
        "metadata": {"name": "kb-bot", "namespace": "default"},
        "spec": {
            "ghostRef": {"name": "kb-bot-ghost", "namespace": "default"},
            "shellRef": {"name": "ClaudeCode", "namespace": "default"},
            "modelRef": {"name": "shared-model", "namespace": "default"},
        },
        "status": {"state": "Available"},
    }

    ghost = Mock(spec=Kind)
    ghost.json = {
        "kind": "Ghost",
        "apiVersion": "agent.wecode.io/v1",
        "metadata": {"name": "kb-bot-ghost", "namespace": "default"},
        "spec": {
            "systemPrompt": "hello",
            "mcpServers": {},
            "defaultKnowledgeBaseRefs": [{"id": 101, "name": "Product Docs"}],
        },
        "status": {"state": "Available"},
    }

    result = service._convert_to_bot_dict(bot, ghost, None, None)

    assert result["default_knowledge_base_refs"] == [
        {"id": 101, "name": "Product Docs"}
    ]


@pytest.mark.parametrize("requirement", ["read", "edit", "", None, "unknown"])
def test_binding_matches_single_opening(test_db, bindings, requirement):
    viewer, libraries, _ = bindings
    for kb in libraries:
        kb.json = {"spec": {"directAccessRequirement": requirement}}
    test_db.flush()
    for kb in libraries:
        expected = can_directly_access_knowledge_base(test_db, kb.id, viewer.id)
        error = default_knowledge_base_binding_error(
            test_db, [kb.id], viewer.id, "default"
        )
        assert (error is None) == expected


def test_binding_combines_inherited_and_explicit_access(test_db, bindings):
    viewer, libraries, _ = bindings
    kb = libraries[3]
    child = Namespace(name="platform/child", owner_user_id=kb.user_id, is_active=True)
    test_db.add(child)
    kb.namespace = child.name
    kb.json = {"spec": {"directAccessRequirement": "edit"}}
    direct = ResourceMember(
        resource_type="KnowledgeBase",
        resource_id=kb.id,
        entity_type="user",
        entity_id=str(viewer.id),
        role="RestrictedAnalyst",
        status="pending",
    )
    test_db.add(direct)
    for status, allowed in [("pending", True), ("approved", False), ("rejected", True)]:
        direct.status = status
        test_db.flush()
        assert can_directly_access_knowledge_base(test_db, kb.id, viewer.id) is allowed
        error = default_knowledge_base_binding_error(
            test_db, [libraries[0].id, kb.id], viewer.id, "default"
        )
        assert (error is None) is allowed


def test_nested_share_and_direct_grant_resolve_independently(test_db, bindings):
    viewer, libraries, _ = bindings
    kb = libraries[3]
    share = (
        test_db.query(ResourceMember)
        .filter_by(resource_type="KnowledgeBase", resource_id=kb.id)
        .one()
    )
    parent = Namespace(name="recipient", owner_user_id=kb.user_id, is_active=True)
    test_db.add(parent)
    test_db.flush()
    nested = ResourceMember(
        resource_type="Namespace",
        resource_id=parent.id,
        entity_type="namespace",
        entity_id=share.entity_id,
        role="Reporter",
        status="approved",
    )
    share.entity_id = str(parent.id)
    direct = ResourceMember(
        resource_type="KnowledgeBase",
        resource_id=kb.id,
        entity_type="user",
        entity_id=str(viewer.id),
        role="Developer",
        status="pending",
    )
    test_db.add_all([nested, direct])
    for requirement, status, allowed in [
        ("read", "pending", True),
        ("edit", "pending", False),
        ("edit", "approved", True),
        ("read", "revoked", False),
    ]:
        kb.json = {"spec": {"directAccessRequirement": requirement}}
        if status == "revoked":
            test_db.delete(nested)
            test_db.delete(direct)
        else:
            direct.status = status
        test_db.flush()
        assert can_directly_access_knowledge_base(test_db, kb.id, viewer.id) is allowed
        error = default_knowledge_base_binding_error(
            test_db, [kb.id], viewer.id, parent.name
        )
        assert (error is None) is allowed


def test_binding_checks_only_current_approved_team_shares(test_db, bindings):
    viewer, libraries, _ = bindings
    kb = libraries[3]
    kb.user_id = viewer.id
    share = (
        test_db.query(ResourceMember)
        .filter_by(resource_type="KnowledgeBase", resource_id=kb.id)
        .one()
    )
    for status in ("pending", "rejected", "approved"):
        share.status = status
        test_db.flush()
        error = default_knowledge_base_binding_error(
            test_db, [kb.id], viewer.id, "platform"
        )
        assert (error is None) == (status == "approved")
    share.entity_id = "99999"
    test_db.flush()
    assert "current group" in default_knowledge_base_binding_error(
        test_db, [kb.id], viewer.id, "platform"
    )


def test_binding_queries_do_not_grow_with_library_count(test_db, bindings):
    viewer, libraries, _ = bindings
    libraries.extend(
        Kind(
            kind="KnowledgeBase",
            name=f"team-{i}",
            namespace="platform",
            user_id=viewer.id,
            is_active=True,
            json={"spec": {}},
        )
        for i in range(10)
    )
    test_db.add_all(libraries)
    test_db.flush()
    engine = test_db.get_bind()
    statements = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", capture)
    try:
        ids = [kb.id for kb in libraries[1:]]
        assert (
            default_knowledge_base_binding_error(
                test_db, ids[:3], viewer.id, "platform"
            )
            is None
        )
        baseline = len(statements)
        statements.clear()
        assert (
            default_knowledge_base_binding_error(test_db, ids, viewer.id, "platform")
            is None
        )
        assert len(statements) <= baseline
    finally:
        event.remove(engine, "before_cursor_execute", capture)
