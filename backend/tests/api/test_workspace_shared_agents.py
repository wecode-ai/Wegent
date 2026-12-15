# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared Agent authorization and configuration boundaries."""

from functools import partial
from typing import Any

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy.orm import Session

from app.models.delivery import ProjectChatAgent
from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.services.auth import verify_task_token
from app.services.device.identity import record_route_id
from app.services.share import team_share_service
from tests.api.test_workspace_collaboration_api import (
    _auth,
    _wegent_team,
    _workspace_project_with_maintainer,
)
from tests.utils.devices import create_app_device

pytestmark = pytest.mark.usefixtures("python_reference_routes")


def _source_component(db: Session, team: Kind, kind: str, ref: dict[str, str]) -> Kind:
    return (
        db.query(Kind)
        .filter_by(
            user_id=team.user_id,
            namespace=ref["namespace"],
            kind=kind,
            name=ref["name"],
        )
        .one()
    )


def _source_bot(db: Session, team: Kind) -> Kind:
    return _source_component(db, team, "Bot", team.json["spec"]["members"][0]["botRef"])


def _native_team(test_db: Session, test_user: User) -> Kind:
    team = _wegent_team(test_db, test_user)
    bot = _source_bot(test_db, team)
    shell = _source_component(test_db, team, "Shell", bot.json["spec"]["shellRef"])
    shell.json = {**shell.json, "spec": {**shell.json["spec"], "shellType": "Codex"}}
    bot.json = {
        **bot.json,
        "spec": {
            **bot.json["spec"],
            "modelRef": None,
            "execution_policy": {"mode": "project_pool"},
            "model_policy": {"mode": "user_select"},
        },
    }
    test_db.commit()
    return team


def _add_private_capabilities(db: Session, team: Kind) -> None:
    bot = _source_bot(db, team)
    spec = bot.json["spec"]
    bot.json = {
        **bot.json,
        "spec": {
            **spec,
            "agent_config": {"env": {"model": "private", "api_key": "owner-key"}},
            "execution_policy": {"mode": "fixed", "environment_id": "34567891"},
        },
    }
    ghost = _source_component(db, team, "Ghost", spec["ghostRef"])
    ghost.json = {
        **ghost.json,
        "spec": {
            **ghost.json["spec"],
            "mcpServers": {"remote": {"headers": {"Authorization": "owner-token"}}},
            "plugins": [{"id": "private", "config": {"value": "owner-config"}}],
            "skills": ["owner-skill"],
        },
    }


def _personal_runtime(
    client: TestClient, token: str, team: Kind, device: Kind, **overrides: Any
) -> Response:
    return client.post(
        "/api/runtime-work/materialize",
        headers=_auth(token),
        json={
            "schemaVersion": 3,
            "wegentTeamId": team.id,
            "taskId": "independent-task",
            "deviceId": record_route_id(device),
            "workspacePath": "/repo",
            "runtime": "codex",
            "modelId": "device-model",
            "modelType": "runtime",
            "message": "Review the change.",
            **overrides,
        },
    )


def _agent_grant(
    team: Kind, entity_type: str, target_id: int | str, role: str = "Developer"
) -> ResourceMember:
    return ResourceMember.create(
        resource_type="CollaborationAgent",
        resource_id=team.id,
        entity_type=entity_type,
        entity_id=str(target_id),
        invited_by_user_id=team.user_id,
        role=role,
        status="approved",
    )


@pytest.mark.parametrize("audience", ["user", "everyone"])
def test_personal_agent_execution_rechecks_use_and_isolates_credentials(
    audience: str,
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
) -> None:
    _, project, recipient, token = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    team = _native_team(test_db, test_user)
    owner_device = create_app_device(test_db, user_id=test_user.id)
    device = create_app_device(test_db, user_id=recipient.id)
    _add_private_capabilities(test_db, team)
    grant = _agent_grant(team, audience, recipient.id if audience == "user" else "all")
    test_db.add(grant)
    test_db.commit()
    materialize = partial(_personal_runtime, test_client, token, team, device)
    assert (
        team_share_service.get_resource_for_use(test_db, team.id, recipient.id) is None
    )
    result = materialize()
    assert result.status_code == 200, result.text
    assert result.json()["runtimeHandle"]["wegentTeam"]["id"] == team.id
    request = result.json()["payload"]["executionRequest"]
    assert request["user_id"] == recipient.id
    identity = verify_task_token(request["auth_token"])
    assert identity and identity.user_id == recipient.id
    assert not identity.personal_runtime_control
    assert request["team_id"] == team.id
    assert request["bot"][0]["capability_mode"] == "follow_device"
    assert "Complete the assigned work." in request["system_prompt"]
    assert request["model_config"]["model_id"] == "device-model"
    assert "owner-" not in result.text and "34567891" not in result.text
    assert materialize(deviceId=record_route_id(owner_device)).status_code == 404
    assert materialize(cloudProjectId=project["id"]).status_code == 422
    denied_model = materialize(
        modelType="user",
        modelOptions={
            "weworkCloudModelNamespace": "default",
            "weworkCloudModelResourceUserId": str(test_user.id),
        },
    )
    assert denied_model.status_code == 403

    test_user.is_active = False
    test_db.commit()
    assert materialize().status_code == 422
    assert materialize(newSession=False).status_code == 422
    test_user.is_active = True
    test_db.commit()
    assert materialize(newSession=False).status_code == 200

    test_db.delete(grant)
    test_db.commit()
    assert materialize(newSession=False).status_code == 422


def test_shared_agent_model_readiness_does_not_export_source_model_credentials(
    test_client: TestClient,
    test_db: Session,
    test_admin_user: User,
    test_user: User,
    test_token: str,
) -> None:
    team = _wegent_team(test_db, test_admin_user)
    device = create_app_device(test_db, user_id=test_user.id)
    test_db.add(_agent_grant(team, "user", test_user.id))
    test_db.commit()
    materialize = partial(_personal_runtime, test_client, test_token, team, device)
    assert materialize().status_code == 422
    ref = _source_bot(test_db, team).json["spec"]["modelRef"]
    model = _source_component(test_db, team, "Model", ref)
    test_db.add(
        ResourceMember.create(
            resource_type="Model",
            resource_id=model.id,
            entity_id=str(test_user.id),
            invited_by_user_id=team.user_id,
            role="Reporter",
            status="approved",
        )
    )
    test_db.commit()
    for model_type in ("runtime", None):
        result = materialize(
            modelId=model.name,
            modelType=model_type,
            initialSupervisor={
                "mode": "suggest",
                "modelSelection": {"modelName": model.name, "modelType": "runtime"},
                "intervalSeconds": 30,
            },
        )
        assert result.status_code == 200
        payload = result.json()["payload"]
        for config in (
            payload["executionRequest"]["model_config"],
            payload["initialSupervisor"]["modelConfig"],
        ):
            assert config["model_id"] == model.name
            assert "api_key" not in config
        assert "test-key" not in result.text


def test_group_agent_use_expires_with_current_membership(
    test_client: TestClient, test_db: Session, test_user: User, test_token: str
) -> None:
    workspace, _, recipient, token = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    team = _native_team(test_db, test_user)
    device = create_app_device(test_db, user_id=recipient.id)
    materialize = partial(_personal_runtime, test_client, token, team, device)
    group = Namespace(
        id=int(workspace["id"]), name="agent-group", owner_user_id=test_user.id
    )
    grant = _agent_grant(team, "namespace", group.id, "Maintainer")
    legacy = _agent_grant(team, "workspace", group.id, "Maintainer")
    test_db.add_all([group, grant, legacy])
    test_db.commit()
    # Neither the project nor its same-numbered parent workspace confers Group access.
    assert materialize(newSession=False).status_code == 422
    test_db.add(
        ResourceMember.create(
            resource_type="Workspace",
            resource_id=int(workspace["id"]),
            entity_id=str(recipient.id),
            role="Viewer",
            status="approved",
        )
    )
    test_db.commit()
    assert materialize().status_code == 422
    assert materialize(newSession=False).status_code == 422

    membership = ResourceMember.create(
        resource_type="Namespace",
        resource_id=group.id,
        entity_id=str(recipient.id),
        role="RestrictedAnalyst",
        status="approved",
    )
    test_db.add(membership)
    test_db.commit()
    assert materialize().status_code == 200
    continued = materialize(newSession=False)
    assert continued.status_code == 200
    assert continued.json()["payload"]["executionRequest"]["new_session"] is False
    for invalid_id in (f"0{group.id}", f"{group.id}x", f"{group.id} "):
        grant.entity_id = invalid_id
        test_db.commit()
        assert materialize(newSession=False).status_code == 422
    grant.entity_id = str(group.id)
    group.is_active = False
    test_db.commit()
    assert materialize(newSession=False).status_code == 422
    group.is_active = True
    membership.role = "Unknown"
    test_db.commit()
    assert materialize(newSession=False).status_code == 422
    membership.role = "Viewer"
    membership.status = "pending"
    test_db.commit()
    assert materialize(newSession=False).status_code == 422
    membership.status = "approved"
    test_db.commit()
    assert materialize(newSession=False).status_code == 200
    test_db.delete(membership)
    test_db.commit()
    assert materialize().status_code == 422
    assert materialize(newSession=False).status_code == 422


@pytest.mark.parametrize("native", [True, False])
def test_workspace_binding_preserves_resource_and_model_permissions(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
    native: bool,
) -> None:
    from app.services.project_chat.service import compiled_bot_config

    workspace, project, maintainer, token = _workspace_project_with_maintainer(
        test_client, test_db, test_token
    )
    team = (
        _native_team(test_db, test_user) if native else _wegent_team(test_db, test_user)
    )
    authorization = test_client.post(
        f"/api/v1/workspaces/{workspace['id']}/agents",
        headers=_auth(test_token),
        json={"team_id": team.id},
    )
    assert authorization.status_code == 201
    assert team_share_service.get_resource(test_db, team.id, maintainer.id) is None

    response = test_client.post(
        f"/api/v1/cloud-projects/{project['id']}/chat-agents",
        headers=_auth(token),
        json={
            "name": "Shared workspace Agent",
            "runtime": "wegent",
            "wegent_team_id": team.id,
        },
    )

    if not native:
        assert response.status_code == 422
        assert "model is unavailable" in response.json()["detail"]
        return

    assert response.status_code == 201, response.text
    assert response.json()["canEdit"] is False
    agent = test_db.get(ProjectChatAgent, response.json()["id"])
    assert agent is not None
    assert (
        compiled_bot_config(test_db, agent, execution_user_id=maintainer.id)[
            "wegent_team_id"
        ]
        == team.id
    )
    # Project execution access must not grant global configuration access.
    assert team_share_service.get_resource(test_db, team.id, maintainer.id) is None
    detail = test_client.get(f"/api/teams/{team.id}", headers=_auth(token))
    assert detail.status_code == 404

    removed = test_client.delete(
        f"/api/v1/workspaces/{workspace['id']}/agents/{team.id}",
        headers=_auth(test_token),
    )
    assert removed.status_code == 204
    denied = test_client.post(
        f"/api/v1/cloud-projects/{project['id']}/chat-agents",
        headers=_auth(token),
        json={"name": "Revoked Agent", "runtime": "wegent", "wegent_team_id": team.id},
    )
    assert denied.status_code == 422
