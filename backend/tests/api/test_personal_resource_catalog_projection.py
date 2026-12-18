# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Catalog discovery must not resolve execution graphs or deployment credentials."""

import json
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.models.delivery import ProjectChatAgent
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.services.execution import team_readiness
from app.services.project_chat.service import compiled_bot_config
from app.services.workspaces import agent_market
from app.services.workspaces.agent_access import project_agent_resources
from app.services.workspaces.agent_market import list_agent_market
from app.services.workspaces.personal_resources import WorkspacePersonalResourceService
from app.services.workspaces.team_support import supported_team
from tests.api.test_personal_resources_queries import _catalog, _kind
from tests.api.test_workspace_collaboration_api import (
    _auth,
    _workspace_project_with_maintainer,
)
from tests.api.test_workspace_shared_agents import _agent_grant, _native_team
from tests.utils.devices import create_app_device

pytestmark = pytest.mark.usefixtures("python_reference_routes")


@pytest.mark.parametrize("size", [2, 86])
async def test_light_catalog_does_not_read_execution_dependencies(
    test_db: Session,
    test_user: User,
    test_admin_user: User,
    monkeypatch: pytest.MonkeyPatch,
    record_property,
    size: int,
) -> None:
    """
    Require a fixed query budget with no execution preflight at either catalog size.
    """
    _catalog(test_db, test_user.id, test_admin_user.id, size)
    validate = Mock(side_effect=AssertionError("Catalog requested execution preflight"))
    monkeypatch.setattr(team_readiness, "validate_team_execution_readiness", validate)
    monkeypatch.setattr(
        "app.core.cache.cache_manager.mget_or_raise", AsyncMock(return_value={})
    )
    statements: list[tuple[str, object]] = []

    def record_sql(connection, cursor, statement, parameters, *args):
        """Collect SELECT statements for the lightweight projection query budget."""
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append((statement, parameters))

    connection = test_db.get_bind()
    user_id = test_user.id
    event.listen(connection, "before_cursor_execute", record_sql)
    try:
        with Session(bind=connection) as db:
            resources = (
                await WorkspacePersonalResourceService().list_personal_resources(
                    db, user_id, include_readiness=False
                )
            )
    finally:
        event.remove(connection, "before_cursor_execute", record_sql)

    assert len(resources["agents"]) == size
    assert {agent["status"] for agent in resources["agents"]} == {"unchecked"}
    validate.assert_not_called()
    assert len(statements) == 3, statements
    kind_reads = [(sql, args) for sql, args in statements if "FROM kinds" in sql]
    assert len(kind_reads) == 2
    team_sql, _ = next((sql, args) for sql, args in kind_reads if "Team" in args)
    assert "JSON_QUOTE(JSON_EXTRACT(kinds.json" in team_sql
    assert "kinds.json AS kinds_json" not in team_sql
    assert not any("resource_members" in sql for sql, _ in statements)
    record_property("agent_count", size)
    record_property("catalog_selects", len(statements))


def _supported_names(db: Session, owner: int) -> list[str]:
    return [
        name
        for (name,) in db.query(Kind.name).filter(
            Kind.user_id == owner, Kind.kind == "Team", supported_team(db)
        )
    ]


def test_market_lists_mixed_teams_but_authorization_checks_all_members(
    test_db: Session, test_user: User
) -> None:
    owner = test_user.id
    leader = {"botRef": {"name": "lead", "namespace": "default"}}
    worker = {"botRef": {"name": "worker", "namespace": "default"}}
    test_db.add_all(
        [
            _kind(owner, "Shell", "custom", {"shellType": "Dify"}),
            _kind(owner, "Bot", "lead", {"shellRef": {"name": "Chat"}}),
            _kind(owner, "Bot", "worker", {"shellRef": {"name": "custom"}}),
            _kind(owner, "Team", "solo", {"members": [leader]}),
            _kind(owner, "Team", "mixed", {"members": [leader, worker]}),
        ]
    )
    test_db.flush()
    assert [row["name"] for row in list_agent_market(test_db, owner)] == [
        "mixed",
        "solo",
    ]
    assert _supported_names(test_db, owner) == ["solo"]


@pytest.mark.parametrize("scope", ["user", "namespace", "group"])
def test_unsupported_shell_scopes(test_db, test_user, test_admin_user, scope):
    owner, other = test_user.id, test_admin_user.id
    ns = Namespace(name="shared-runtime", owner_user_id=owner)
    test_db.add(ns)
    namespace = "default" if scope == "user" else ns.name
    shell = _kind(other, "Shell", "alias", {"runtime": "Agno"}, ns.name)
    bot = _kind(
        owner, "Bot", "worker", {"shellRef": {"name": "alias", "namespace": namespace}}
    )
    team = _kind(owner, "Team", "mixed", {"members": [{"botRef": {"name": "worker"}}]})
    test_db.add_all([shell, bot, team])
    test_db.flush()
    if scope != "group":
        test_db.add(
            ResourceMember.create(
                resource_type="Shell",
                resource_id=shell.id,
                entity_type=scope,
                entity_id=str(owner if scope == "user" else ns.id),
                role="Developer",
                status="approved",
                invited_by_user_id=other,
            )
        )
        test_db.flush()
    assert [row["team_id"] for row in list_agent_market(test_db, owner)] == [team.id]
    assert not _supported_names(test_db, owner)
    catalog = WorkspacePersonalResourceService()._load_personal_resource_catalog(
        test_db, owner, False
    )
    assert [agent["team_id"] for agent in catalog.agents] == [team.id]


@pytest.mark.parametrize("namespace", ["default", "shared-runtime"])
def test_authorization_resolves_public_and_group_bots(
    test_db: Session, test_user: User, test_admin_user: User, namespace: str
) -> None:
    owner = test_user.id
    public = namespace == "default"
    if not public:
        test_db.add(Namespace(name=namespace, owner_user_id=owner))
    member = {"botRef": {"name": "worker", "namespace": namespace}}
    bot = _kind(
        0 if public else test_admin_user.id,
        "Bot",
        "worker",
        {"shellRef": {"name": "Dify"}},
        namespace,
    )
    team = _kind(owner, "Team", "mixed", {"members": [member]})
    test_db.add_all([bot, team])
    test_db.flush()
    assert [row["team_id"] for row in list_agent_market(test_db, owner)] == [team.id]
    assert not _supported_names(test_db, owner)
    catalog = WorkspacePersonalResourceService()._load_personal_resource_catalog(
        test_db, owner, False
    )
    assert [agent["team_id"] for agent in catalog.agents] == [team.id]
    if public:
        # An untyped personal Shell must not mask the builtin.
        test_db.add(_kind(owner, "Shell", "Dify", {}))
        test_db.flush()
        assert not _supported_names(test_db, owner)

        private = _kind(owner, "Bot", "worker", {"shellRef": {"name": "Chat"}})
        test_db.add(private)
        test_db.flush()
        assert _supported_names(test_db, owner) == ["mixed"]
        private.is_active = False
        test_db.flush()
        assert not _supported_names(test_db, owner)


def test_market_work_is_independent_of_unrelated_resources(
    test_db: Session, test_user: User, test_admin_user: User
) -> None:
    if test_db.get_bind().dialect.name != "sqlite":
        return
    owner, other = test_user.id, test_admin_user.id
    _catalog(test_db, owner, other, 2)
    dbapi = test_db.connection().connection.driver_connection

    def measure(start, count):
        test_db.add_all(
            _kind(other, kind, f"unrelated-{i}", {})
            for i in range(start, start + count)
            for kind in ("CollaborationWorkspace", "Team", "Bot")
        )
        test_db.add_all(
            _kind(owner, "Bot", f"unbound-{i}", {}) for i in range(start, start + count)
        )
        test_db.flush()
        steps = 0

        def count_steps():
            nonlocal steps
            steps += 1
            return 0

        dbapi.set_progress_handler(count_steps, 1)
        try:
            result = list_agent_market(test_db, owner)
        finally:
            dbapi.set_progress_handler(None, 0)
        return result, steps

    before, small = measure(0, 10)
    after, large = measure(10, 200)
    assert before == after
    assert large <= small + 100, (small, large)


@pytest.mark.parametrize("size", [2, 86])
def test_market_reads_only_three_projections_at_any_catalog_size(
    test_db: Session, test_user: User, test_admin_user: User, size: int
) -> None:
    _catalog(test_db, test_user.id, test_admin_user.id, size)
    owner = test_user.id
    connection = test_db.get_bind()
    queries = []

    def observe(_connection, _cursor, statement, _parameters, *_):
        if statement.lstrip().upper().startswith("SELECT"):
            queries.append(statement)

    event.listen(connection, "before_cursor_execute", observe)
    try:
        agents = list_agent_market(test_db, owner)
    finally:
        event.remove(connection, "before_cursor_execute", observe)
    assert len(agents) == size
    assert len(queries) == 3
    assert not any("kinds.json AS kinds_json" in query for query in queries)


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
def test_light_catalog_keeps_scope_names_and_devices_without_unused_bindings(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_admin_user: User,
    test_token: str,
    monkeypatch: pytest.MonkeyPatch,
    metadata: object,
) -> None:
    """
    Preserve owned-resource visibility, stable deletion names and display names.
    """
    monkeypatch.setattr(
        "app.core.cache.cache_manager.mget_or_raise", AsyncMock(return_value={})
    )
    team = _kind(test_user.id, "Team", "catalog-agent", {})
    team.json = {**team.json, "metadata": metadata}
    device = _kind(test_user.id, "Device", "catalog-device", {})
    inactive = _kind(test_user.id, "Team", "inactive-agent", {})
    inactive.is_active = False
    foreign = _kind(test_admin_user.id, "Team", "foreign-agent", {})
    test_db.add_all([team, device, inactive, foreign])
    test_db.commit()

    response = test_client.get(
        "/api/v1/resources?include_readiness=false", headers=_auth(test_token)
    )

    assert response.status_code == 200, response.text
    resources = response.json()
    assert resources["agents"] == [
        {
            "id": str(team.id),
            "team_id": team.id,
            "technical_name": team.name,
            "shared": False,
            "name": (
                "Review Agent"
                if metadata == {"displayName": "Review Agent"}
                else team.name
            ),
            "owner_type": "user",
            "owner_id": str(test_user.id),
            "owner_name": test_user.user_name,
            "status": "unchecked",
        }
    ]
    assert resources["execution_environments"][0]["device_id"] == device.id
    assert resources["execution_environments"][0]["status"] == "offline"
    assert "workspace_ids" not in resources["execution_environments"][0]

    # The original endpoint remains a full readiness contract for older clients.
    for query in ["", "?include_readiness=true"]:
        original = test_client.get(
            f"/api/v1/resources{query}", headers=_auth(test_token)
        )
        assert original.status_code == 200
        assert original.json()["agents"][0]["status"] == "unavailable"
        assert original.json()["agents"][0]["technical_name"] == team.name
        assert original.json()["agents"][0]["shared"] is False
        assert original.json()["agents"][0]["execution_environment_ids"] == [
            str(device.id)
        ]
        assert original.json()["agents"][0]["workspace_ids"] == []
        assert original.json()["execution_environments"][0]["workspace_ids"] == []


def test_selecting_catalog_agent_does_not_bypass_execution_validation(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject a selected agent whose execution configuration changed after discovery."""
    monkeypatch.setattr(
        "app.core.cache.cache_manager.mget_or_raise", AsyncMock(return_value={})
    )
    workspace, project, maintainer, _ = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    team = _native_team(test_db, test_user)
    shared = test_client.post(
        f"/api/v1/workspaces/{workspace['id']}/agents",
        headers=_auth(test_token),
        json={"team_id": team.id},
    )
    assert shared.status_code == 201, shared.text
    bound = test_client.post(
        f"/api/v1/cloud-projects/{project['id']}/chat-agents",
        headers=_auth(test_token),
        json={"name": "Catalog Agent", "runtime": "wegent", "wegent_team_id": team.id},
    )
    assert bound.status_code == 201, bound.text
    binding = test_db.get(ProjectChatAgent, bound.json()["id"])
    assert (
        compiled_bot_config(test_db, binding, execution_user_id=test_user.id)[
            "wegent_team_id"
        ]
        == team.id
    )
    picker = f"/api/v1/resources?catalog=agents&project_id={project['id']}"

    def candidates():
        response = test_client.get(picker, headers=_auth(test_token))
        assert response.status_code == 200, response.text
        return [row["team_id"] for row in response.json()["agents"]]

    assert candidates() == [team.id]
    # The same bound Team may be offered to several projects. Only the exact
    # active project grant can supply the device in this picker.
    device = create_app_device(test_db, user_id=test_user.id)
    offer = _agent_grant(team, "project", "different-project")
    test_db.add(offer)
    test_db.flush()
    test_db.add(
        ResourceMember.create(
            resource_type="CollaborationAgentDevice",
            resource_id=device.id,
            entity_type="agent_grant",
            entity_id=str(offer.id),
            invited_by_user_id=test_user.id,
            role="Developer",
            status="approved",
        )
    )
    test_db.commit()

    def project_device():
        response = test_client.get(picker, headers=_auth(test_token))
        assert response.status_code == 200, response.text
        [agent] = response.json()["agents"]
        return agent["has_fixed_device"]

    assert not project_device()
    offer.entity_id = str(project["id"])
    test_db.commit()
    assert project_device()
    [shared] = list_agent_market(test_db, maintainer.id, str(project["id"]))
    assert shared["has_fixed_device"] and shared["can_delegate"]
    assert not list_agent_market(test_db, maintainer.id)
    offer.status = "rejected"
    test_db.commit()
    assert not project_device()
    assert not list_agent_market(test_db, maintainer.id, str(project["id"]))
    removed = test_client.delete(
        f"/api/v1/workspaces/{workspace['id']}/agents/{team.id}",
        headers=_auth(test_token),
    )
    assert removed.status_code == 204, removed.text
    assert candidates() == []
    restored = test_client.post(
        f"/api/v1/workspaces/{workspace['id']}/agents",
        headers=_auth(test_token),
        json={"team_id": team.id},
    )
    assert restored.status_code == 201, restored.text
    team.json = {**team.json, "spec": {}}
    test_db.commit()
    catalog = test_client.get(
        "/api/v1/resources?include_readiness=false", headers=_auth(test_token)
    )
    assert catalog.status_code == 200
    selected = next(
        agent for agent in catalog.json()["agents"] if agent["team_id"] == team.id
    )
    assert selected["status"] == "unchecked"

    with pytest.raises(HTTPException) as rejected:
        compiled_bot_config(test_db, binding, execution_user_id=test_user.id)
    assert rejected.value.status_code == 422
    assert (
        rejected.value.detail
        == f"Wegent Team is not runnable: Team '{team.name}' configuration is invalid"
    )


@pytest.mark.parametrize("audience", ["user", "everyone"])
def test_catalog_rechecks_group_resource_authority(
    audience: str, test_db: Session, test_user: User, test_admin_user: User
) -> None:
    grantor, recipient = test_user.id, test_admin_user.id
    group = Namespace(name="source-group", owner_user_id=recipient)
    team = _kind(grantor, "Team", "review", {}, group.name)
    model = _kind(recipient, "Model", "other-author", {}, group.name)
    device = _kind(grantor, "Device", "personal", {})
    test_db.add_all([group, team, model, device])
    test_db.flush()
    membership = ResourceMember.create(
        resource_type="Namespace",
        resource_id=group.id,
        entity_type="user",
        entity_id=str(grantor),
        role="Maintainer",
        status="approved",
    )
    offer = _agent_grant(team, audience, recipient if audience == "user" else "all")
    test_db.add_all([membership, offer])
    test_db.flush()
    for resource in (model, device):
        test_db.add(
            ResourceMember.create(
                resource_type=f"CollaborationAgent{resource.kind}",
                resource_id=resource.id,
                entity_type="agent_grant",
                entity_id=str(offer.id),
                invited_by_user_id=grantor,
                role="Developer",
                status="approved",
            )
        )

    def model_provided() -> bool:
        test_db.flush()
        [agent] = list_agent_market(test_db, recipient)
        assert agent["has_fixed_device"]
        return agent["has_fixed_model"]

    assert not model_provided()
    membership.role = "Owner"
    assert model_provided()
    assert not test_db.execute(project_agent_resources(test_db, "21")).first()
    project_offer = _agent_grant(team, "project", "21")
    test_db.add(project_offer)
    test_db.flush()
    test_db.add(
        ResourceMember.create(
            resource_type="CollaborationAgentModel",
            resource_id=model.id,
            entity_type="agent_grant",
            entity_id=str(project_offer.id),
            invited_by_user_id=grantor,
            role="Developer",
            status="approved",
        )
    )
    test_db.flush()
    project_resources = project_agent_resources(test_db, "21")
    scoped = test_db.execute(project_resources).one()
    assert scoped.model and not scoped.device
    membership.status = "rejected"
    assert not model_provided()
    assert not test_db.execute(project_resources).one().model
    group.owner_user_id = grantor
    assert model_provided()
    group.is_active = False
    assert not model_provided()
    group.is_active = True
    for namespace in ("default", "other-group", "source-group/child"):
        model.namespace = namespace
        assert not model_provided()
    model.namespace = group.name
    model.json = {"spec": {"workspaceOwnerId": group.id}}
    assert not model_provided()


def test_market_counts_distinct_recent_successful_tasks(
    monkeypatch: pytest.MonkeyPatch,
    test_db: Session,
    test_user: User,
    test_admin_user: User,
) -> None:
    _catalog(test_db, test_user.id, test_admin_user.id, 2)
    first, _ = list_agent_market(test_db, test_user.id)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    for item, days, status in [
        ("a", 1, "completed"),
        ("a", 2, "completed"),
        ("b", 29, "completed"),
        ("c", 31, "completed"),
        ("d", 1, "failed"),
    ]:
        test_db.add(
            LoopItemExecution(
                team_id=first["team_id"],
                loop_item_id=item,
                status=status,
                completed_at=now - timedelta(days=days),
            )
        )
    selection = {"team_ref": first["team_id"]}
    for item, payload in [
        ("a", json.dumps({"runtime_selection": selection})),
        ("native", json.dumps({"runtime_selection": selection})),
        ("legacy", json.dumps(selection)),
        ("invalid", "malformed"),
    ]:
        test_db.add(
            LoopItemExecution(
                team_id=0,
                loop_item_id=item,
                execution_payload=payload,
                status="completed",
                completed_at=now,
            )
        )
    test_db.flush()
    monkeypatch.setattr(agent_market, "_activity", agent_market._MarketActivity())
    clock = Mock(return_value=0)
    monkeypatch.setattr(agent_market, "monotonic", clock)
    rows = list_agent_market(test_db, test_user.id, include_activity=True)
    assert [row["completed_tasks_30d"] for row in rows] == [4, 0]
    test_db.add(_kind(test_user.id, "Team", "new-team", {}))
    test_db.flush()
    statements = []
    connection = test_db.get_bind()

    def observe(_connection, _cursor, statement, _parameters, *_):
        if "loop_item_executions" in statement:
            statements.append(statement)

    event.listen(connection, "before_cursor_execute", observe)
    try:
        cached = list_agent_market(test_db, test_user.id, include_activity=True)
        assert sorted(row["completed_tasks_30d"] for row in cached) == [0, 0, 4]
        assert not statements
        clock.return_value = 3600
        list_agent_market(test_db, test_user.id, include_activity=True)
        assert len(statements) == 1
    finally:
        event.remove(connection, "before_cursor_execute", observe)
