# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Exercise namespace grants with real MySQL connection collations."""

import os
import uuid
from collections.abc import Iterator

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.orm import Session

from app.api.endpoints.admin.public_ghosts import (
    create_public_ghost,
    delete_public_ghost,
)
from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument
from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember
from app.schemas.admin import PublicGhostCreate
from app.services.adapters.task_kinds.task_detail_helpers import get_bots_for_subtasks
from app.services.adapters.team_kinds import team_kinds_service
from app.services.execution.readiness_context import TeamReadinessContext
from app.services.execution.team_readiness import validate_team_execution_readiness
from app.services.knowledge import catalog_providers
from app.services.knowledge.catalog import (
    KnowledgeCatalogFilters,
    get_knowledge_catalog_response,
)
from app.services.public_bot_ghosts import (
    ghost_references,
    lock_public_ghost,
    retire_bot_ghost,
    save_bot_ghost,
)
from app.services.workspaces.personal_resources import _list_owned_agents


@pytest.fixture(scope="module")
def mysql_url() -> Iterator[URL]:
    url = make_url(os.environ["TEAM_NAMESPACE_MYSQL_TEST_URL"])
    assert url.get_backend_name() == "mysql"
    assert url.host in {"127.0.0.1", "localhost"}
    database = f"team_namespace_test_{uuid.uuid4().hex}"
    admin_engine = create_engine(url.set(database=None), isolation_level="AUTOCOMMIT")
    try:
        with admin_engine.connect() as connection:
            connection.exec_driver_sql(f"CREATE DATABASE `{database}`")
            try:
                yield url.set(database=database)
            finally:
                connection.exec_driver_sql(f"DROP DATABASE `{database}`")
    finally:
        admin_engine.dispose()


@pytest.fixture
def mysql_db(mysql_url: URL) -> Iterator[Session]:
    engine = create_engine(mysql_url)
    try:
        for model in (Kind, Namespace, ResourceMember):
            model.__table__.create(engine, checkfirst=True)
        with Session(engine) as db:
            yield db
            db.rollback()
    finally:
        engine.dispose()


def test_knowledge_catalog_uses_the_same_namespace_match_for_filters_and_labels(
    mysql_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    KnowledgeDocument.__table__.create(mysql_db.get_bind(), checkfirst=True)
    company = Namespace(
        name="catalog-company",
        display_name="Company",
        owner_user_id=1,
        level="organization",
    )
    kb = Kind(
        user_id=1,
        kind="KnowledgeBase",
        name="catalog-kb",
        namespace="CATALOG-COMPANY",
        json={"spec": {"name": "Catalog KB"}},
        is_active=True,
    )
    mysql_db.add_all([company, kb])
    mysql_db.flush()
    monkeypatch.setattr(
        catalog_providers,
        "_access_resolver",
        lambda db, *_: catalog_providers.CatalogAccess(
            db.query(Kind).filter(Kind.kind == "KnowledgeBase"),
            None,
            frozenset({company.name}),
        ),
    )

    page = get_knowledge_catalog_response(
        mysql_db,
        1,
        KnowledgeCatalogFilters(level="organization", space_level="organization"),
    )
    assert page.level_counts == {"organization": 1}
    assert page.organization_count == 1
    assert page.space_counts == {"catalog-company": 1}
    scoped = get_knowledge_catalog_response(
        mysql_db, 1, KnowledgeCatalogFilters(space_namespace="catalog-company")
    )
    assert [item.id for item in scoped.items] == [kb.id]
    assert scoped.space_counts["catalog-company"] == 1
    assert [
        (
            item.id,
            item.namespace_level,
            item.knowledge_level,
            item.namespace_display_name,
        )
        for item in page.items
    ] == [(kb.id, "organization", "organization", "Company")]
    for filters in (
        KnowledgeCatalogFilters(level="group"),
        KnowledgeCatalogFilters(space_level="group"),
    ):
        assert get_knowledge_catalog_response(mysql_db, 1, filters).items == []


@pytest.mark.parametrize(
    "metadata",
    [
        None,
        [],
        {"displayName": 42},
        {"displayName": ""},
        {"displayName": "Review Agent"},
    ],
)
def test_personal_catalog_projects_metadata_without_execution_specs(
    mysql_db: Session, metadata: object
) -> None:
    """Verify native MySQL JSON projection handles supported and malformed metadata."""
    name = f"catalog-{uuid.uuid4().hex}"
    team = Kind(
        user_id=42,
        kind="Team",
        name=name,
        namespace="default",
        json={"metadata": metadata, "spec": {"members": []}},
        is_active=True,
    )
    mysql_db.add(team)
    mysql_db.flush()

    summaries = _list_owned_agents(mysql_db, 42, include_readiness=False)

    assert len(summaries) == 1
    assert summaries[0].id == team.id
    assert summaries[0].status == "unchecked"
    assert summaries[0].name == (
        "Review Agent" if metadata == {"displayName": "Review Agent"} else name
    )


def _create_namespace_grants(db: Session, member_role: str) -> tuple[Namespace, Kind]:
    child = Namespace(name="parent/child", owner_user_id=1)
    db.add(child)
    db.flush()
    db.add(
        ResourceMember(
            resource_type="Namespace",
            resource_id=child.id,
            entity_type="user",
            entity_id="2",
            role=member_role,
            status="approved",
        )
    )
    allowed_team = None
    for name, entity_type, entity_id, status in (
        ("allowed", "namespace", str(child.id), "approved"),
        ("pending", "namespace", str(child.id), "pending"),
        ("malformed", "namespace", f"{child.id}suffix", "approved"),
        ("workspace", "workspace", str(child.id), "approved"),
        ("other-namespace", "namespace", str(child.id + 1), "approved"),
    ):
        team = Kind(user_id=1, kind="Team", name=name, namespace="parent", json={})
        db.add(team)
        db.flush()
        db.add(
            ResourceMember(
                resource_type="Team",
                resource_id=team.id,
                entity_type=entity_type,
                entity_id=entity_id,
                role="Reporter",
                status=status,
            )
        )
        if name == "allowed":
            allowed_team = team
    db.flush()
    assert allowed_team is not None
    return child, allowed_team


@pytest.mark.parametrize("collation", ["utf8mb4_0900_ai_ci", "utf8mb4_unicode_ci"])
@pytest.mark.parametrize("member_role", ["Reporter", "RestrictedAnalyst"])
def test_namespace_grants_with_connection_collation(
    mysql_db: Session, collation: str, member_role: str
) -> None:
    mysql_db.execute(text(f"SET NAMES utf8mb4 COLLATE {collation}"))
    child, team = _create_namespace_grants(mysql_db, member_role)

    result = team_kinds_service._build_accessible_teams_query(
        mysql_db, user_id=2, scope="group", group_name=child.name
    )

    assert result is not None
    query, _ = result
    assert query.count() == 1
    rows = query.limit(1).all()
    assert [row.team_id for row in rows] == [team.id]
    assert rows[0].access_source == "namespace_authorization"
    assert rows[0].restricted_guest_access == (member_role == "RestrictedAnalyst")


def _resource(kind: str, name: str, spec: dict, user_id: int = 1) -> Kind:
    """Build an active resource with the requested identity for MySQL coverage."""
    return Kind(
        user_id=user_id,
        kind=kind,
        name=name,
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": kind,
            "metadata": {"name": name, "namespace": "default"},
            "spec": spec,
        },
    )


@pytest.mark.parametrize("collation", ["utf8mb4_0900_ai_ci", "utf8mb4_unicode_ci"])
def test_recovered_shell_references_preserve_exact_user_ids(
    mysql_db: Session, collation: str
) -> None:
    """Recover approved Shells across collations without accepting ID prefixes."""
    mysql_db.execute(text(f"SET NAMES utf8mb4 COLLATE {collation}"))
    bots = []
    for name, entity_id in [("approved", "11"), ("padded", "011"), ("suffix", "11x")]:
        shell = _resource(
            "Shell", name, {"shellType": "ClaudeCode", "supportModel": []}, user_id=99
        )
        mysql_db.add(shell)
        mysql_db.flush()
        mysql_db.add(
            ResourceMember(
                resource_type="Shell",
                resource_id=shell.id,
                entity_type="user",
                entity_id=entity_id,
                role="Reporter",
                status="approved",
            )
        )
        bots.append(
            _resource(
                "Bot",
                name,
                {
                    "ghostRef": {"name": "ghost", "namespace": "default"},
                    "shellRef": {"name": name, "namespace": "default"},
                },
                user_id=11,
            )
        )
    bots.append(
        _resource(
            "Bot",
            "other-owner",
            {
                "ghostRef": {"name": "ghost", "namespace": "default"},
                "shellRef": {"name": "approved", "namespace": "default"},
            },
            user_id=12,
        )
    )
    mysql_db.add_all(bots)
    mysql_db.flush()

    summaries = get_bots_for_subtasks(mysql_db, {bot.id for bot in bots})

    assert [summaries[bot.id]["shell_type"] for bot in bots] == [
        "ClaudeCode",
        "",
        "",
        "",
    ]


def test_ghost_reference_index_distinguishes_json_null_from_a_string(
    mysql_db: Session,
) -> None:
    ghost = _resource("Ghost", "null", {}, user_id=0)
    malformed = _resource("Bot", "null-ref", {"ghostRef": {"name": None}}, user_id=0)
    valid = _resource(
        "Bot", "literal-null-ref", {"ghostRef": {"name": "null"}}, user_id=0
    )
    mysql_db.add_all([ghost, malformed, valid])
    mysql_db.flush()

    bots, _ = ghost_references(mysql_db, ghost)
    assert [row.id for row in bots.all()] == [valid.id]


@pytest.mark.asyncio
async def test_retiring_owned_ghost_preserves_a_legacy_reference_with_different_case(
    mysql_db: Session,
) -> None:
    owner = _resource("Bot", "owner", {}, user_id=0)
    source = _resource("Ghost", "MixedCaseGhost", {}, user_id=0)
    mysql_db.add_all([owner, source])
    mysql_db.flush()
    owned = save_bot_ghost(mysql_db, source, source.json, owner.id)
    mysql_db.flush()
    mysql_db.add(
        _resource(
            "Bot", "legacy", {"ghostRef": {"name": owned.name.lower()}}, user_id=0
        )
    )
    mysql_db.flush()

    with pytest.raises(HTTPException, match="referenced by public bots: legacy"):
        await delete_public_ghost(owned.id, mysql_db, None)
    retire_bot_ghost(mysql_db, (owned.name, owned.namespace), owner.id)
    mysql_db.flush()

    assert mysql_db.get(Kind, owned.id) is not None


@pytest.mark.asyncio
async def test_inherited_ghost_is_indexed_and_preserved_when_its_owner_edits(
    mysql_db: Session,
) -> None:
    owner = _resource("Bot", "inheritance-owner", {}, user_id=0)
    source = _resource(
        "Ghost", "InheritanceBase", {"systemPrompt": "original"}, user_id=0
    )
    mysql_db.add_all([owner, source])
    mysql_db.flush()
    owned = save_bot_ghost(mysql_db, source, source.json, owner.id)
    mysql_db.flush()
    mysql_db.add(
        _resource(
            "Ghost",
            "derived",
            {"baseGhostRef": {"name": owned.name.lower(), "user_id": 0}},
            user_id=23,
        )
    )
    mysql_db.flush()

    _, inherited = ghost_references(mysql_db, owned)
    query = inherited.with_entities(Kind.id).statement
    explain = (
        mysql_db.execute(
            text(
                "EXPLAIN FORMAT=TRADITIONAL "
                + str(
                    query.compile(
                        mysql_db.get_bind(), compile_kwargs={"literal_binds": True}
                    )
                )
            )
        )
        .mappings()
        .all()
    )
    assert explain[0]["key"] == "ix_kinds_ghost_reference"
    with pytest.raises(HTTPException, match="still referenced"):
        await delete_public_ghost(owned.id, mysql_db, None)

    modified = save_bot_ghost(
        mysql_db, owned, {"spec": {"systemPrompt": "edited"}}, owner.id
    )
    assert modified is not owned
    retire_bot_ghost(mysql_db, (owned.name, owned.namespace), owner.id)
    mysql_db.flush()
    assert mysql_db.get(Kind, owned.id).json["spec"]["systemPrompt"] == "original"


def test_retiring_case_alias_does_not_reload_pending_bindings(
    mysql_db: Session,
) -> None:
    source = _resource("Ghost", "AliasBase", {"systemPrompt": "original"}, user_id=0)
    source.namespace = "MixedSpace"
    owner = _resource("Bot", "alias-owner", {}, user_id=0)
    mysql_db.add_all([owner, source])
    mysql_db.flush()
    owned = save_bot_ghost(mysql_db, source, source.json, owner.id)
    mysql_db.flush()
    mysql_db.autoflush = False
    alias = lock_public_ghost(mysql_db, owned.name, "mixedspace")
    assert alias is owned
    save_bot_ghost(
        mysql_db,
        alias,
        {
            "spec": {
                "systemPrompt": "original",
                "defaultKnowledgeBaseRefs": [{"id": 77}],
            }
        },
        owner.id,
    )
    retire_bot_ghost(
        mysql_db, (owned.name, "MixedSpace"), owner.id, (owned.name, "mixedspace")
    )
    mysql_db.flush()
    mysql_db.expire(owned)
    assert owned.json["spec"]["defaultKnowledgeBaseRefs"] == [{"id": 77}]


@pytest.mark.asyncio
async def test_creating_inheritor_rechecks_base_after_concurrent_deletion(
    mysql_db: Session,
) -> None:
    base = _resource("Ghost", "concurrent-base", {"systemPrompt": "base"}, user_id=0)
    mysql_db.add(base)
    mysql_db.flush()
    base_id = base.id
    mysql_db.commit()

    with Session(mysql_db.bind) as writer:
        # The writer's consistent-read snapshot predates the deletion in the
        # other transaction. The locking read must still see the deletion.
        assert writer.get(Kind, base_id) is not None
        await delete_public_ghost(base_id, mysql_db, None)
        with pytest.raises(HTTPException, match="base Ghost is unavailable"):
            await create_public_ghost(
                PublicGhostCreate(
                    name="concurrent-derived",
                    namespace="default",
                    ghost_json={"spec": {"baseGhostRef": {"name": "concurrent-base"}}},
                ),
                writer,
                None,
            )


@pytest.mark.parametrize("collation", ["utf8mb4_0900_ai_ci", "utf8mb4_unicode_ci"])
@pytest.mark.parametrize("referenced_model", [False, True])
def test_batched_readiness_preserves_database_name_matching(
    mysql_db: Session, collation: str, referenced_model: bool
) -> None:
    """Preserve MySQL name matching for direct and approved dependency references."""
    mysql_db.execute(text(f"SET NAMES utf8mb4 COLLATE {collation}"))
    model = _resource(
        "Model",
        "MixedCaseModel",
        {"modelConfig": {"env": {"model": "openai", "model_id": "test"}}},
        user_id=2 if referenced_model else 1,
    )
    team = _resource(
        "Team",
        "Team",
        {
            "members": [{"botRef": {"name": "mixedcasebot", "namespace": "default"}}],
            "collaborationModel": "solo",
        },
    )
    mysql_db.add_all(
        [
            model,
            team,
            _resource("Shell", "MixedCaseShell", {"shellType": "Chat"}),
            _resource("Ghost", "MixedCaseGhost", {"systemPrompt": "Test."}),
            _resource(
                "Bot",
                "MixedCaseBot",
                {
                    "ghostRef": {"name": "mixedcaseghost", "namespace": "default"},
                    "shellRef": {"name": "mixedcaseshell", "namespace": "default"},
                    "modelRef": {"name": "mixedcasemodel", "namespace": "default"},
                },
            ),
        ]
    )
    mysql_db.flush()
    if referenced_model:
        mysql_db.add(
            ResourceMember(
                resource_type="Model",
                resource_id=model.id,
                entity_type="user",
                entity_id="1",
                role="Developer",
                status="approved",
            )
        )
        mysql_db.flush()

    validate_team_execution_readiness(mysql_db, team=team, execution_user_id=1)
    validate_team_execution_readiness(
        mysql_db,
        team=team,
        execution_user_id=1,
        context=TeamReadinessContext(mysql_db, [team], 1),
    )
