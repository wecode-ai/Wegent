# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Coding executors must receive member Skills and their MCP dependencies."""

from types import SimpleNamespace

import pytest

from app.services.execution.request_builder import TaskRequestBuilder
from shared.models.db import User


@pytest.mark.parametrize(
    ("shell_type", "member_connector"),
    [("ClaudeCode", False), ("Codex", False), ("Codex", True)],
)
def test_coordinate_request_preserves_member_capabilities_after_late_preload(
    test_db, mocker, shell_type, member_connector
):
    builder = TaskRequestBuilder(test_db)
    test_db.add(User(id=7, user_name="alice", password_hash="unused"))
    test_db.flush()
    member_skill = SimpleNamespace(
        id=42,
        user_id=7,
        namespace="default",
        json={
            "kind": "Skill",
            "metadata": {"name": "review", "namespace": "default"},
            "spec": {
                "description": "Review changes",
                "mcpServers": {"review": {"command": "review-mcp", "type": "stdio"}},
            },
            "status": {"fileHash": "member-content-hash"},
        },
    )
    member_mcp = {"name": "member-mcp", "type": "stdio", "command": "member-mcp"}
    bot_configs = [
        {"name": "leader", "shell_type": shell_type, "skills": [], "mcp_servers": []},
        {
            "name": "reviewer",
            "shell_type": shell_type,
            "skills": ["review"],
            "skill_refs": {"review": {"skill_id": 42, "namespace": "default"}},
            "mcp_servers": [member_mcp],
        },
    ]
    team = SimpleNamespace(id=5, user_id=7, name="team", namespace="default", json={})
    user = SimpleNamespace(id=7, user_name="alice")
    bot = SimpleNamespace(
        id=9, json={"spec": {"ghostRef": {"name": "lead", "namespace": "default"}}}
    )
    mocker.patch(
        "app.services.execution.request_builder.Team.model_validate",
        return_value=SimpleNamespace(
            spec=SimpleNamespace(collaborationModel="coordinate")
        ),
    )
    for method, value in {
        "_get_bot_for_subtask": bot,
        "_build_workspace": {},
        "_build_user_info": {"id": 7},
        "_get_model_config": {},
        "_get_base_system_prompt": "Coordinate the reviewers.",
        "_inject_conditional_provider_skills": [],
        "_get_bot_skills": ([], [], [], {}),
        "_build_bot_config": bot_configs,
        "_build_mcp_servers": [],
        "_is_group_chat": False,
        "_generate_auth_token": "task-jwt",
        "_generate_skill_identity_token": "skill-jwt",
    }.items():
        mocker.patch.object(builder, method, return_value=value)
    find_skill = mocker.patch.object(
        builder, "_find_attached_skill_by_ref", return_value=member_skill
    )
    if member_connector:
        bot_configs[0]["skills"] = ["plan"]
        bot_configs[0]["skill_refs"] = {
            "plan": {"skill_id": 43, "namespace": "default"}
        }
        builder._get_bot_skills.return_value = (
            [
                {
                    "name": "plan",
                    "skill_id": 43,
                    "connector_slug": "plan-app",
                    "connector_available": True,
                },
                {
                    "name": "unselected",
                    "skill_id": 44,
                    "connector_slug": "other-app",
                    "connector_available": True,
                },
            ],
            [],
            [],
            bot_configs[0]["skill_refs"].copy(),
        )
        mocker.patch.object(
            builder,
            "_build_skill_data",
            return_value={
                "name": "review",
                "connector_slug": "review-app",
                "connector_available": True,
            },
        )

    result = builder.build(
        subtask=SimpleNamespace(id=2, message_id=33),
        task=SimpleNamespace(id=1, user_id=7, json={"spec": {}}, project_id=None),
        user=user,
        team=team,
        message="Review the changes",
    )

    find_skill.assert_called_once_with("review", skill_id=42)
    assert result.skill_names == (["plan", "unselected"] if member_connector else [])
    assert result.bot[0]["skills"] == result.skill_names
    assert result.bot[1]["skills"] == ["review"]
    leader_servers = [dict(server) for server in result.bot[0]["mcp_servers"]]
    assert [server["headers"]["X-Connector-App"] for server in leader_servers] == (
        ["plan-app"] if member_connector else []
    )
    member_servers = result.bot[1]["mcp_servers"]
    assert len(member_servers) == 2
    assert member_servers[0] == member_mcp
    if member_connector:
        assert member_servers[1]["headers"] == {
            "Authorization": "Bearer ${{task_token}}",
            "X-Connector-App": "review-app",
        }
        assert member_servers[1]["url"] == "${{backend_api_url}}/mcp/connectors/sse"
    else:
        assert member_servers[1] == {
            "name": "review",
            "command": "review-mcp",
            "type": "stdio",
        }
    expected_ref = {
        "skill_id": 42,
        "namespace": "default",
        "is_public": False,
        "content_hash": "sha256:member-content-hash",
    }
    assert "review" not in result.skill_refs
    assert "review" not in result.bot[0]["skill_refs"]
    assert result.bot[1]["skill_refs"]["review"] == expected_ref

    # Context processing adds a preload after the initial coordinate request.
    result.bot[0]["exclusive_resources"] = ["initial", "retained"]
    mocker.patch.object(
        builder,
        "_get_bot_ghost_capabilities",
        return_value=SimpleNamespace(exclusive_resources=["late", "retained"]),
    )
    result.preload_skills = ["knowledge"]
    builder._get_bot_skills.return_value = (
        [{"name": "knowledge"}],
        ["knowledge"],
        ["knowledge"],
        {},
    )
    result = builder.resolve_request_preload_skills(
        request=result, bot=bot, team=team, user=user
    )

    assert result.skill_names == ["knowledge"]
    assert result.bot[0]["exclusive_resources"] == (
        ["initial", "retained", "late"]
        if shell_type == "Codex"
        else ["initial", "retained"]
    )
    assert result.bot[1]["skill_refs"]["review"] == expected_ref
    assert "review" not in result.skill_refs
    assert result.bot[0]["mcp_servers"] == leader_servers
    assert result.bot[1]["mcp_servers"] == member_servers
