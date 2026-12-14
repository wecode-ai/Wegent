"""CP09/CP10/CP13: project management does not transfer source ownership."""

import pytest

from app.models.delivery import ProjectChatAgent
from app.models.kind import Kind
from app.services.project_chat.service import compiled_bot_config
from tests.api.test_collaboration_permission_contract import invite
from tests.api.test_collaboration_permission_contract import scope as scope

pytestmark = pytest.mark.usefixtures("python_reference_routes")


def test_project_agent_materializes_acp_team_and_keeps_selected_instance(
    test_client, test_db, scope
):
    owner = scope["space"]["owner_user_id"]
    model = {
        "runtime": "acp",
        "provider": "acp-opencode",
        "model_id": "test-model",
        "source": "native",
    }
    device = Kind(
        kind="Device",
        name="acp-project-agent-device",
        namespace="default",
        user_id=owner,
        is_active=True,
        json={
            "spec": {
                "runnerCatalog": {
                    "runtimes": ["acp"],
                    "models": [
                        {**model, "label": "Model", "local_model_id": "test-model"}
                    ],
                }
            }
        },
    )
    test_db.add(device)
    test_db.commit()
    base = f"/api/v1/cloud-projects/{scope['project']['id']}/chat-agents"
    response = test_client.post(
        base,
        headers=scope["owner"],
        json={
            "name": "OpenCode Agent",
            "runtime": "acp",
            "execution_policy": {"mode": "fixed", "environment_id": str(device.id)},
            "model_policy": {"mode": "fixed", "model": model},
        },
    )
    assert response.status_code == 201, response.text
    agent = response.json()
    stored = test_db.get(ProjectChatAgent, agent["id"])
    team = stored.metadata_json["teamRef"]
    assert compiled_bot_config(test_db, stored)["runtime"] == "acp"

    response = test_client.patch(
        f"{base}/{agent['id']}",
        headers=scope["owner"],
        json={"version": agent["version"], "system_prompt": "Updated project prompt"},
    )
    assert response.status_code == 200, response.text
    test_db.refresh(stored)
    config = compiled_bot_config(test_db, stored)
    assert config["teamRef"] == team
    assert config["runtime"] == "acp"
    assert config["model_policy"]["model"]["provider"] == "acp-opencode"
    assert config["system_prompt"] == "Updated project prompt"


@pytest.mark.parametrize("role", ["Maintainer", "Developer", "Viewer"])
@pytest.mark.parametrize("archived", [False, True])
def test_cp10_cp13_inline_edit_capability_matches_update_authority(
    test_client, test_db, scope, role, archived
):
    invite(test_client, scope, role, project=True)
    base = f"/api/v1/cloud-projects/{scope['project']['id']}/chat-agents"
    response = test_client.post(
        base, headers=scope["owner"], json={"name": "Project definition"}
    )
    assert response.status_code == 201, response.text
    agent = response.json()
    if archived:
        response = test_client.patch(
            f"{base}/{agent['id']}",
            headers=scope["owner"],
            json={"version": agent["version"], "status": "archived"},
        )
        assert response.status_code == 200, response.text
        agent = response.json()
    response = test_client.get(
        f"{base}?include_archived={'true' if archived else 'false'}",
        headers=scope["member"],
    )
    if archived and role != "Maintainer":
        assert response.status_code == 403, response.text
    else:
        assert response.status_code == 200, response.text
        row = next(row for row in response.json() if row["id"] == agent["id"])
        assert row["canEdit"] is (role == "Maintainer")
    response = test_client.patch(
        f"{base}/{agent['id']}",
        headers=scope["member"],
        json={"version": agent["version"], "system_prompt": "Edited by administrator"},
    )
    assert response.status_code == (200 if role == "Maintainer" else 403), response.text
    stored = test_db.get(ProjectChatAgent, agent["id"])
    test_db.refresh(stored)
    assert stored.created_by_user_id == scope["space"]["owner_user_id"]
    assert stored.status == ("archived" if archived else "active")
    assert stored.metadata_json.get("system_prompt", "") == (
        "Edited by administrator" if role == "Maintainer" else ""
    )


def test_cp09_private_definition_does_not_gain_admin_edit_capability(test_db, scope):
    from app.services.project_chat.agent_permissions import can_edit_project_definition

    agent = ProjectChatAgent(
        id="private-definition",
        cloud_project_id=scope["project"]["id"],
        created_by_user_id=scope["space"]["owner_user_id"],
        metadata_json={"visibility": "private"},
    )
    assert not can_edit_project_definition(test_db, agent, scope["user"].id)


@pytest.mark.parametrize(
    "configuration",
    [
        {"system_prompt": "Cannot change a shared source"},
        {"execution_policy": {"mode": "project_pool"}},
        {"model_policy": {"mode": "user_select"}},
        {"mcp_servers": {"private": {"command": "review"}}},
    ],
)
def test_cp10_project_maintainer_does_not_gain_shared_source_edit_authority(
    test_client, test_db, scope, configuration
):
    invite(test_client, scope, "Maintainer", project=True)
    base = f"/api/v1/cloud-projects/{scope['project']['id']}/chat-agents"
    response = test_client.post(
        base, headers=scope["owner"], json={"name": "Shared source reference"}
    )
    assert response.status_code == 201, response.text
    agent = response.json()
    stored = test_db.get(ProjectChatAgent, agent["id"])
    stored.metadata_json = {**stored.metadata_json, "wegent_team_id": 12345}
    test_db.commit()
    test_db.refresh(stored)
    assert stored.metadata_json["wegent_team_id"] == 12345
    assert "teamRef" not in stored.metadata_json
    original_metadata = dict(stored.metadata_json)
    response = test_client.patch(
        f"{base}/{agent['id']}",
        headers=scope["member"],
        json={"version": agent["version"], **configuration},
    )
    assert response.status_code == 403, response.text
    test_db.refresh(stored)
    assert stored.metadata_json == original_metadata
    assert stored.created_by_user_id == scope["space"]["owner_user_id"]
