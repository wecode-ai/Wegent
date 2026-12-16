# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Discover shared Agents by their product names and bind them to projects."""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.models.delivery import ProjectChatAgent
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.services.project_chat.service import compiled_bot_config
from app.services.share import team_share_service
from tests.api.test_workspace_collaboration_api import (
    _auth,
    _workspace_project_with_maintainer,
)
from tests.api.test_workspace_shared_agents import _agent_grant, _native_team
from tests.utils.devices import create_app_device
from tests.utils.namespace_members import add_group_member, group_namespace

pytestmark = pytest.mark.usefixtures("python_reference_routes")


@pytest.mark.parametrize(
    "catalog_query", ["", "?include_readiness=true", "?include_readiness=false"]
)
@pytest.mark.parametrize("display_name", ["代码审查智能体", "Review Agent", None, ""])
def test_discover_and_bind_workspace_agent_by_display_name(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
    display_name: str | None,
    catalog_query: str,
) -> None:
    workspace, project, maintainer, token = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    membership = test_client.post(
        f"/api/v1/workspaces/{workspace['id']}/members",
        headers=_auth(test_token),
        json={"user_id": maintainer.id, "role": "Maintainer"},
    )
    assert membership.status_code == 201
    team = _native_team(test_db, test_user)
    team.json = {
        **team.json,
        "metadata": {**team.json["metadata"], "displayName": display_name},
    }
    test_db.commit()
    expected_name = display_name or team.name

    personal = test_client.get("/api/v1/resources", headers=_auth(test_token))
    assert personal.status_code == 200
    personal_agent = next(
        agent for agent in personal.json()["agents"] if agent["team_id"] == team.id
    )
    assert personal_agent["name"] == expected_name

    shared = test_client.post(
        f"/api/v1/workspaces/{workspace['id']}/agents",
        headers=_auth(test_token),
        json={"team_id": team.id},
    )
    assert shared.status_code == 201
    assert shared.json()["name"] == expected_name
    catalog = test_client.get(
        f"/api/v1/workspaces/{workspace['id']}/agents{catalog_query}",
        headers=_auth(token),
    )
    assert catalog.status_code == 200
    selected = next(
        agent for agent in catalog.json()["items"] if agent["name"] == expected_name
    )
    assert selected["team_id"] == team.id
    assert selected["status"] == (
        "unchecked" if catalog_query.endswith("false") else "available"
    )
    assert selected["can_edit"] is False

    response = test_client.post(
        f"/api/v1/cloud-projects/{project['id']}/chat-agents",
        headers=_auth(token),
        json={
            "name": selected["name"],
            "runtime": "wegent",
            "wegent_team_id": selected["team_id"],
            "share_with_workspace": True,
        },
    )
    assert response.status_code == 201, response.text
    assert response.json()["name"] == expected_name
    assert response.json()["canUse"] is True
    assert response.json()["canEdit"] is False
    binding = test_db.get(ProjectChatAgent, response.json()["id"])
    assert (
        compiled_bot_config(test_db, binding, execution_user_id=maintainer.id)[
            "wegent_team_id"
        ]
        == team.id
    )
    assert team_share_service.get_resource(test_db, team.id, maintainer.id) is None

    bindings = test_client.get(
        f"/api/v1/cloud-projects/{project['id']}/chat-agents", headers=_auth(token)
    )
    assert bindings.status_code == 200
    assert [agent["name"] for agent in bindings.json()] == [expected_name]

    removed = test_client.delete(
        f"/api/v1/workspaces/{workspace['id']}/agents/{team.id}",
        headers=_auth(test_token),
    )
    assert removed.status_code == 204
    revoked = test_client.get(
        f"/api/v1/cloud-projects/{project['id']}/chat-agents", headers=_auth(token)
    )
    assert revoked.status_code == 200
    assert revoked.json()[0]["canUse"] is False


def test_market_only_projects_approved_grants_and_routing_modes(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
) -> None:
    workspace, _, maintainer, token = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    team = _native_team(test_db, test_user)
    team.json = {
        **team.json,
        "spec": {**team.json["spec"], "quick_phrases": ["Explain this invoice"]},
    }
    ref = team.json["spec"]["members"][0]["botRef"]
    bot = (
        test_db.query(Kind)
        .filter_by(
            user_id=test_user.id, kind="Bot", namespace="default", name=ref["name"]
        )
        .one()
    )
    bot.json = {
        **bot.json,
        "spec": {
            **bot.json["spec"],
            "execution_policy": {"mode": "fixed", "environment_id": "99135742"},
            "model_policy": {"mode": "user_select"},
        },
    }
    test_db.commit()
    path = f"/api/v1/workspaces/{workspace['id']}"
    market = "/api/v1/resources?catalog=agents"

    owner = test_client.get(market, headers=_auth(test_token))
    mine = next(row for row in owner.json()["agents"] if row["team_id"] == team.id)
    assert mine["has_fixed_device"] is True
    assert mine["example"] == "Explain this invoice"
    assert mine["runtime"] == bot.json["spec"]["shellRef"]["name"]

    def visible():
        result = test_client.get(market, headers=_auth(token))
        assert result.status_code == 200, result.text
        assert "99135742" not in result.text
        assert "Explain this invoice" not in result.text
        return [row for row in result.json()["agents"] if row["team_id"] == team.id]

    assert (
        test_client.post(
            f"{path}/agents", json={"team_id": team.id}, headers=_auth(test_token)
        ).status_code
        == 201
    )
    assert not visible()
    everyone = _agent_grant(team, "everyone", "all")
    test_db.add(everyone)
    test_db.commit()
    [row] = visible()
    assert row["can_delegate"] and not row["can_maintain"]
    assert not row["has_fixed_device"] and not row["has_fixed_model"]
    assert not row["workspace_ids"]
    everyone.role = "Maintainer"
    test_db.commit()
    assert not visible()
    everyone.role = "Developer"
    everyone.entity_id = "all "
    test_db.commit()
    assert not visible()
    test_db.delete(everyone)
    test_db.commit()
    assert not visible()
    assert (
        test_client.post(
            f"{path}/members",
            json={"user_id": maintainer.id, "role": "Maintainer"},
            headers=_auth(test_token),
        ).status_code
        == 201
    )
    [row] = visible()
    assert row["shared"] is True
    assert row["runtime"] is None
    assert not row["can_delegate"] and not row["can_maintain"]
    assert row["workspace_ids"] == [str(workspace["id"])]
    assert row["has_fixed_device"] is False
    assert row["has_fixed_model"] is False
    assert "model_policy" not in row and "members" not in row
    assert (
        test_client.delete(
            f"{path}/agents/{team.id}", headers=_auth(test_token)
        ).status_code
        == 204
    )
    assert not visible()

    group = group_namespace(test_db, "discovery", owner_user_id=maintainer.id)
    add_group_member(test_db, group, test_user, "Developer")
    direct = _agent_grant(team, "user", maintainer.id)
    inherited = _agent_grant(team, "namespace", group.id, "Maintainer")
    test_db.add_all([direct, inherited])
    test_db.commit()
    [row] = visible()
    assert row["can_delegate"] and row["can_maintain"]
    assert not row["has_fixed_device"]
    assert not row["workspace_ids"]
    device = create_app_device(test_db, user_id=test_user.id)
    model = Kind(
        kind="Model",
        namespace="default",
        name="private-model",
        user_id=test_user.id,
        is_active=True,
        json={"spec": {"isWeworkAvailable": True}},
    )
    test_db.add(model)
    test_db.flush()
    for grant, resource in ((direct, device), (inherited, model)):
        test_db.add(
            ResourceMember(
                resource_type="CollaborationAgent" + resource.kind,
                resource_id=resource.id,
                entity_type="agent_grant",
                entity_id=str(grant.id),
                invited_by_user_id=test_user.id,
                role="Developer",
                status="approved",
            )
        )
    test_db.commit()
    [row] = visible()
    assert row["has_fixed_device"] and row["has_fixed_model"]
    assert "private-model" not in str(row)
    device.is_active = False
    test_db.commit()
    [row] = visible()
    assert not row["has_fixed_device"] and row["has_fixed_model"]
    group.level = "organization"
    test_db.commit()
    [row] = visible()
    assert row["can_delegate"] and not row["can_maintain"]
    assert not row["has_fixed_model"]
    group.level = "group"
    test_user.is_active = False
    test_db.commit()
    assert not visible()
    test_user.is_active = True
    test_db.delete(inherited)
    test_db.commit()
    [row] = visible()
    assert row["can_delegate"] and not row["can_maintain"]
    direct.invited_by_user_id = maintainer.id
    test_db.commit()
    assert not visible()


@pytest.mark.parametrize("metadata", [None, [], {"displayName": 42}])
def test_invalid_agents_remain_listed_as_unavailable(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
    metadata: object,
) -> None:
    workspace, _, _, _ = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    team = _native_team(test_db, test_user)
    team.json = {**team.json, "metadata": metadata}
    test_db.commit()

    shared = test_client.post(
        f"/api/v1/workspaces/{workspace['id']}/agents",
        headers=_auth(test_token),
        json={"team_id": team.id},
    )
    assert shared.status_code == 201
    assert shared.json()["name"] == team.name
    assert shared.json()["status"] == "unavailable"

    personal = test_client.get("/api/v1/resources", headers=_auth(test_token))
    assert personal.status_code == 200
    selected = next(
        agent for agent in personal.json()["agents"] if agent["team_id"] == team.id
    )
    assert selected["name"] == team.name
    assert selected["status"] == "unavailable"
