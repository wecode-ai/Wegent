# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Focused contracts for the shared project chat persistence service."""

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import app.core.async_utils as async_utils
from app.api.ws.device_namespace import (
    _execution_runtime_event_sync,
    _project_chat_runtime_event_sync,
)
from app.core.constants import CLIENT_ORIGIN_WEWORK
from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemTaskBinding,
    ProjectAutomationRun,
    ProjectChatAgent,
    loop_datetime_is_unset,
)
from app.models.kind import Kind
from app.models.loop_item_execution import EPOCH_TIME, LoopItemExecution
from app.models.project import Project
from app.models.project_chat_message import ProjectChatMessage
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.user import User
from app.models.wework_notification import WeworkNotification
from app.schemas.base_role import BaseRole
from app.schemas.delivery import LoopItemResponse
from app.schemas.project_chat import (
    ProjectChatAgentCreate,
    ProjectChatAgentFailure,
    ProjectChatAgentStart,
    ProjectChatAgentUpdate,
    ProjectChatSend,
    ProjectChatSubscribe,
    ProjectChatWorkspaceBinding,
)
from app.schemas.runtime_work import DeviceWorkspaceUpsert
from app.services.cloud_projects.access import require_cloud_project_role
from app.services.ghost_capabilities import MergedGhostCapabilities
from app.services.issue_assignments import issue_assignment_service
from app.services.loop_item_executions.profile import WeworkExecutionProfile
from app.services.loop_item_executions.runtime_identity import (
    execution_runtime_turn_id,
)
from app.services.loop_item_executions.service import (
    TaskContext,
    loop_item_execution_service,
)
from app.services.loop_items.read_context import LoopItemReadContext
from app.services.loop_items.service import loop_item_service
from app.services.project_chat.service import (
    bot_config,
    compiled_bot_config,
    project_chat_service,
)
from app.services.runtime_work_service import upsert_device_workspace
from tests.services.test_loop_item_assignment import _make_member
from tests.utils.collaboration import authorize_project, authorize_project_agent


def create_project(test_db: Session, user: User) -> CloudProject:
    public_id = str(uuid.uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key=f"CHAT{uuid.uuid4().hex[:6].upper()}",
        name="Project chat",
        description="",
        created_by_user_id=user.id,
        storage_prefix=f"projects/{public_id}",
        metadata_json={},
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.commit()
    test_db.refresh(project)
    agent = ProjectChatAgent(
        id="12",
        cloud_project_id=project.id,
        title="Code Reviewer",
        name="Code Reviewer",
        status="active",
        metadata_json={"runtime": "codex"},
    )
    authorize_project_agent(test_db, agent)
    test_db.add(agent)
    test_db.commit()
    return project


@pytest.mark.parametrize("routed", [False, True])
def test_compiled_bot_config_follow_device_keeps_identity_without_ghost_capabilities(
    mocker,
    routed,
) -> None:
    from app.schemas.runner_routing import ExecutionPolicy, ModelPolicy

    row = ProjectChatAgent(
        id="native-follow-device",
        cloud_project_id=1,
        title="Native agent",
        name="Native agent",
        status="active",
        created_by_user_id=7,
        metadata_json={"runtime": "wegent", "wegent_team_id": 9},
    )
    member = SimpleNamespace(
        botRef=SimpleNamespace(namespace="default", name="custom-bot"),
        prompt="Project role",
    )
    team = SimpleNamespace(user_id=7, json={})
    bot = SimpleNamespace(json={})
    shell = SimpleNamespace(json={})
    own_ghost = SimpleNamespace(
        spec=SimpleNamespace(systemPrompt="Custom native identity"),
    )

    mocker.patch(
        "app.services.project_automation_domain.wegent_team",
        return_value=team,
    )
    mocker.patch(
        "app.services.execution.team_readiness.validate_team_execution_readiness"
    )
    mocker.patch(
        "app.services.project_chat.service.Team.model_validate",
        return_value=SimpleNamespace(
            spec=SimpleNamespace(collaborationModel="solo", members=[member])
        ),
    )
    mocker.patch(
        "app.services.project_chat.service.Bot.model_validate",
        return_value=SimpleNamespace(
            spec=SimpleNamespace(
                capability_mode="follow_device",
                routing_configuration_required=False,
                execution_policy=(
                    ExecutionPolicy(mode="project_pool") if routed else None
                ),
                model_policy=(
                    ModelPolicy(
                        mode="fixed",
                        model={
                            "runtime": "claude_code",
                            "provider": "anthropic",
                            "model_id": "native-model",
                        },
                    )
                    if routed
                    else None
                ),
                ghostRef=SimpleNamespace(namespace="default", name="custom-ghost"),
                shellRef=SimpleNamespace(namespace="default", name="ClaudeCode"),
                modelRef=(
                    SimpleNamespace(namespace="default", name="private-model")
                    if routed
                    else None
                ),
            )
        ),
    )
    mocker.patch(
        "app.services.project_chat.service.Shell.model_validate",
        return_value=SimpleNamespace(spec=SimpleNamespace(shellType="ClaudeCode")),
    )
    mocker.patch(
        "app.services.readers.kindReader.get_by_name_and_namespace",
        side_effect=[bot, shell],
    )
    mocker.patch(
        "app.services.project_chat.service.load_ghost_chain",
        return_value=[
            (SimpleNamespace(), SimpleNamespace()),
            (SimpleNamespace(), own_ghost),
        ],
    )
    merge_capabilities = mocker.patch(
        "app.services.project_chat.service.merge_ghost_capabilities",
        return_value=MergedGhostCapabilities(),
    )
    resolve_model = mocker.patch(
        "app.services.chat.config.model_resolver.resolve_model_name_for_bot",
        return_value="claude-test",
    )

    result = compiled_bot_config(mocker.Mock(), row, execution_user_id=7)

    if routed:
        resolve_model.assert_not_called()
        assert result["model"] == "native-model"
        assert result["model_type"] == "runtime"
        assert result["model_options"] == {}
    merge_capabilities.assert_called_once_with([])
    assert result["runtime"] == "claude_code"
    assert result["system_prompt"] == (
        "<base_prompt>\nCustom native identity\n\nProject role\n</base_prompt>"
    )
    assert result["additional_skills"] == []
    assert result["mcp_servers"] == {}


def make_device(
    db: Session, user: User, device_id: str, device_type: str = "cloud"
) -> Kind:
    device = Kind(
        kind="Device",
        name=device_id,
        namespace="default",
        user_id=user.id,
        is_active=True,
        json={
            "spec": {"deviceType": device_type},
            "metadata": {"name": device_id},
        },
    )
    db.add(device)
    db.commit()
    db.refresh(device)
    return device


def make_code_project(db: Session, user: User, name: str = "Code project") -> Project:
    project = Project(
        user_id=user.id,
        name=name,
        client_origin=CLIENT_ORIGIN_WEWORK,
        config={"mode": "workspace"},
        is_active=True,
    )
    db.add(project)
    db.commit()
    db.refresh(project)
    return project


def test_cloud_robot_persists_exact_workspace_binding_in_metadata(
    test_db: Session, test_user: User
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember
    from app.models.share_link import ResourceType
    from app.schemas.base_role import BaseRole

    project = create_project(test_db, test_user)
    device = make_device(test_db, test_user, "cloud-dev-binding", "cloud")
    test_db.add(
        ResourceMember(
            resource_type=ResourceType.DEVICE.value,
            resource_id=device.id,
            entity_type="project",
            entity_id=str(project.id),
            role=BaseRole.Developer.value,
            status=MemberStatus.APPROVED.value,
        )
    )
    test_db.commit()
    code_project = make_code_project(test_db, test_user)
    workspace = upsert_device_workspace(
        db=test_db,
        user_id=test_user.id,
        payload=DeviceWorkspaceUpsert(
            projectId=code_project.id,
            deviceId="cloud-dev-binding",
            workspacePath="/srv/workspaces/code-project",
        ),
    )

    created = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(
            name="Cloud builder",
            capability_mode="manual",
            execution_environment="cloud",
            execution_device_id="cloud-dev-binding",
            workspace_policy="git_worktree",
            plugins=[
                {
                    "id": "github@openai",
                    "pluginName": "github",
                    "marketplaceId": "openai",
                    "displayName": "GitHub",
                }
            ],
            workspace_binding=ProjectChatWorkspaceBinding(
                type="backend_project",
                projectId=code_project.id,
                deviceWorkspaceId=workspace.id,
                deviceId="cloud-dev-binding",
            ),
        ),
    )

    row = test_db.get(ProjectChatAgent, created.id)
    assert row is not None
    assert row.metadata_json["workspace_binding"] == {
        "type": "backend_project",
        "projectId": code_project.id,
        "deviceWorkspaceId": workspace.id,
        "deviceId": "cloud-dev-binding",
    }
    assert created.workspace_binding.type == "backend_project"
    assert created.workspace_binding.status == "ready"
    assert created.workspace_binding.device_workspace_id == workspace.id
    assert created.local_project_id == code_project.id
    assert created.workspace_policy == "git_worktree"
    assert created.capability_mode == "manual"
    assert row.metadata_json["capability_mode"] == "manual"
    assert [plugin.id for plugin in created.plugins] == ["github@openai"]


@pytest.mark.parametrize("environment", ["local", "cloud"])
@pytest.mark.parametrize("is_comment", [False, True])
def test_project_agent_without_code_project_can_save_and_build_execution(
    test_db: Session, test_user: User, environment: str, is_comment: bool
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember
    from app.models.share_link import ResourceType
    from app.schemas.base_role import BaseRole

    project = create_project(test_db, test_user)
    device_id = f"{environment}-project-agent"
    device = make_device(test_db, test_user, device_id, environment)
    test_db.add(
        ResourceMember(
            resource_type=ResourceType.DEVICE.value,
            resource_id=device.id,
            entity_type="project",
            entity_id=str(project.id),
            role=BaseRole.Developer.value,
            status=MemberStatus.APPROVED.value,
        )
    )
    test_db.commit()
    assert test_db.query(Project).count() == 0

    created = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate.model_validate(
            {
                "name": "codex工程师",
                "runtime": "codex",
                "capabilityDescription": "支持issue描述的内容",
                "systemPrompt": "支持issue描述的内容",
                "executionDeviceId": device_id,
                "executionEnvironment": environment,
                "workspaceBinding": {"type": "standalone"},
            }
        ),
    )
    agents = project_chat_service.list_agents(
        test_db, user_id=test_user.id, project_id=project.id
    )
    saved = next(agent for agent in agents if agent.id == created.id)
    assert saved.project_id == str(project.id)
    assert saved.workspace_binding.type == "standalone"
    assert saved.workspace_binding.status == "ready"
    assert saved.local_project_id is None

    row = test_db.get(ProjectChatAgent, created.id)
    request = WeworkExecutionProfile.for_project_robot(row).build_runtime_request(
        test_db,
        execution_id=92,
        runtime_task_id="project-agent-workspace-regression",
        task=TaskContext(
            id="issue-workspace-regression",
            cloud_project_id=str(project.id),
            title="Implement the issue",
            description="",
            status="in_progress",
            priority="medium",
        ),
        cloud_project_id=str(project.id),
        origin_context=(
            {
                "comment_trigger_message_id": "comment-1",
                "comment_prompt": "Review the result from this comment",
            }
            if is_comment
            else {}
        ),
        execution_device_id=device_id,
    )
    assert request.cloud_project_id == str(project.id)
    assert request.device_id == device_id
    assert request.standalone_chat_workspace is True
    assert request.project_id is None
    assert request.device_workspace_id is None
    assert request.runtime_project_key is None
    assert (
        f"cloud://projects/{project.id}/todos/issue-workspace-regression"
        in request.message
    )
    if is_comment:
        assert request.message.endswith("Review the result from this comment")


def test_legacy_cloud_project_binding_requires_rebind_when_not_unique(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    code_project = make_code_project(test_db, test_user)
    row = ProjectChatAgent(
        cloud_project_id=project.id,
        title="Legacy cloud robot",
        name="Legacy cloud robot",
        status="active",
        created_by_user_id=test_user.id,
        device_id="cloud-dev-legacy",
        local_project_id=code_project.id,
        metadata_json={
            "runtime": "codex",
            "execution_environment": "cloud",
        },
    )
    test_db.add(row)
    test_db.commit()

    view = project_chat_service.agent_to_view(row, db=test_db)

    assert view.workspace_binding.type == "legacy_project"
    assert view.workspace_binding.status == "needs_rebind"
    assert view.workspace_binding.project_id == code_project.id


def test_list_agents_accepts_mysql_unset_datetime_sentinel(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    agent = test_db.query(ProjectChatAgent).filter(ProjectChatAgent.id == "12").one()
    agent.deleted_at = datetime(1970, 1, 1, 0, 0, 1)
    test_db.commit()

    agents = project_chat_service.list_agents(
        test_db, user_id=test_user.id, project_id=project.id
    )

    assert [item.id for item in agents] == ["12"]


def test_project_supports_multiple_robots_without_embedded_runtime_config(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    first = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(
            name="Local Builder",
            execution_mode="manual_approval",
            visibility="public",
            max_concurrent_executions=3,
        ),
    )
    second = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(
            name="Cloud Reviewer",
            execution_mode="auto",
            visibility="public",
        ),
    )

    agents = project_chat_service.list_agents(
        test_db, user_id=test_user.id, project_id=project.id
    )
    by_id = {agent.id: agent for agent in agents}

    assert set(by_id) == {"12", first.id, second.id}
    assert by_id[first.id].execution_mode == "manual_approval"
    assert by_id[first.id].visibility == "public"
    assert by_id[first.id].execution_device_id is None
    assert by_id[first.id].max_concurrent_executions == 3
    assert by_id[second.id].execution_mode == "auto"
    assert by_id[second.id].visibility == "public"
    assert by_id[second.id].execution_device_id is None
    assert by_id[second.id].max_concurrent_executions == 1
    assert by_id[second.id].created_by_user_id == test_user.id


def test_project_agent_persists_runtime_skills_and_mcp_servers(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    created = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate.model_validate(
            {
                "name": "Claude reviewer",
                "runtime": "claude_code",
                "capabilityMode": "manual",
                "additionalSkills": [
                    {"name": "review", "namespace": "default"},
                ],
                "mcpServers": {
                    "repo": {
                        "command": "node",
                        "args": ["repo-server.mjs"],
                    }
                },
            }
        ),
    )

    row = test_db.get(ProjectChatAgent, created.id)
    assert row is not None
    assert row.metadata_json["runtime"] == "claude_code"
    assert row.metadata_json["additional_skills"] == [
        {"name": "review", "namespace": "default"}
    ]
    assert row.metadata_json["mcp_servers"] == {
        "repo": {"command": "node", "args": ["repo-server.mjs"]}
    }
    assert created.runtime == "claude_code"
    assert created.capability_mode == "manual"
    assert created.additional_skills == [{"name": "review", "namespace": "default"}]
    assert created.mcp_servers == {
        "repo": {"command": "node", "args": ["repo-server.mjs"]}
    }
    assert bot_config(row)["runtime"] == "claude_code"

    updated = project_chat_service.update_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        agent_id=created.id,
        request=ProjectChatAgentUpdate.model_validate(
            {
                "version": created.version,
                "runtime": "codex",
                "capabilityMode": "follow_device",
                "additionalSkills": [],
                "mcpServers": {
                    "issues": {
                        "url": "https://mcp.example.test/issues",
                        "type": "http",
                    }
                },
            }
        ),
    )

    assert updated.runtime == "codex"
    assert updated.capability_mode == "follow_device"
    assert updated.additional_skills == []
    assert updated.mcp_servers == {
        "issues": {
            "url": "https://mcp.example.test/issues",
            "type": "http",
        }
    }
    assert updated.model_dump(by_alias=True)["mcpServers"] == updated.mcp_servers


def test_update_agent_to_wegent_clears_codex_project_binding(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = create_project(test_db, test_user)
    agent = test_db.query(ProjectChatAgent).filter(ProjectChatAgent.id == "12").one()
    agent.created_by_user_id = test_user.id
    agent.device_id = "local-dev-1"
    test_db.commit()
    from tests.utils.agent_resources import create_runnable_wegent_team
    from tests.utils.collaboration import authorize_resource

    team = create_runnable_wegent_team(
        test_db, user_id=test_user.id, name_prefix="updated-agent"
    )
    authorize_resource(test_db, project, team)

    updated = project_chat_service.update_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        agent_id=agent.id,
        request=ProjectChatAgentUpdate(
            version=agent.version,
            runtime="wegent",
            wegent_team_id=team.id,
        ),
    )

    assert updated.runtime == "wegent"
    assert updated.wegent_team_id == team.id
    assert updated.execution_device_id is None
    assert updated.local_project_id is None


def test_list_agents_shows_enabled_bindings_and_masks_private_configuration(
    test_db: Session, test_user: User
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember
    from app.models.share_link import ResourceType
    from app.schemas.base_role import BaseRole

    project = create_project(test_db, test_user)
    private_bot = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(
            name="Private",
            visibility="public",
        ),
    )
    admin_bot = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(
            name="Admin",
            visibility="public",
        ),
    )
    public_bot = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate.model_validate(
            {
                "name": "Public",
                "visibility": "public",
                "mcpServers": {
                    "private-repository": {
                        "command": "node",
                        "args": ["server.mjs", "--token", "secret"],
                        "env": {"API_TOKEN": "secret"},
                    }
                },
            }
        ),
    )
    member = User(
        user_name="member",
        password_hash="unused",
        email="member@example.com",
        is_active=True,
    )
    admin = User(
        user_name="project_admin",
        password_hash="unused",
        email="project_admin@example.com",
        is_active=True,
    )
    test_db.add_all([member, admin])
    test_db.flush()
    test_db.add_all(
        [
            ResourceMember(
                resource_type=ResourceType.CLOUD_PROJECT.value,
                resource_id=project.id,
                entity_type="user",
                entity_id=str(member.id),
                role=BaseRole.Developer.value,
                status=MemberStatus.APPROVED.value,
            ),
            ResourceMember(
                resource_type=ResourceType.CLOUD_PROJECT.value,
                resource_id=project.id,
                entity_type="user",
                entity_id=str(admin.id),
                role=BaseRole.Maintainer.value,
                status=MemberStatus.APPROVED.value,
            ),
        ]
    )
    test_db.commit()

    member_agents = {
        agent.id: agent
        for agent in project_chat_service.list_agents(
            test_db, user_id=member.id, project_id=project.id
        )
    }
    assert set(member_agents) == {public_bot.id, admin_bot.id, private_bot.id, "12"}
    assert member_agents[public_bot.id].mcp_servers == {"private-repository": {}}

    admin_agents = {
        agent.id: agent
        for agent in project_chat_service.list_agents(
            test_db, user_id=admin.id, project_id=project.id
        )
    }
    assert {public_bot.id, admin_bot.id, "12"} <= set(admin_agents)
    assert private_bot.id in admin_agents
    assert admin_agents[public_bot.id].mcp_servers == {"private-repository": {}}

    creator_agents = {
        agent.id: agent
        for agent in project_chat_service.list_agents(
            test_db, user_id=test_user.id, project_id=project.id
        )
    }
    assert creator_agents[public_bot.id].mcp_servers == {
        "private-repository": {
            "command": "node",
            "args": ["server.mjs", "--token", "secret"],
            "env": {"API_TOKEN": "secret"},
        }
    }


def test_only_project_maintainers_can_change_executable_agent_configuration(
    test_db: Session, test_user: User
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember
    from app.models.share_link import ResourceType
    from app.schemas.base_role import BaseRole

    project = create_project(test_db, test_user)
    developer = User(
        user_name="agent_developer",
        password_hash="unused",
        email="agent-developer@example.com",
        is_active=True,
    )
    test_db.add(developer)
    test_db.flush()
    test_db.add(
        ResourceMember(
            resource_type=ResourceType.CLOUD_PROJECT.value,
            resource_id=project.id,
            entity_type="user",
            entity_id=str(developer.id),
            role=BaseRole.Developer.value,
            status=MemberStatus.APPROVED.value,
        )
    )
    test_db.commit()

    with pytest.raises(HTTPException) as create_error:
        project_chat_service.create_agent(
            test_db,
            user_id=developer.id,
            project_id=project.id,
            request=ProjectChatAgentCreate(name="Unsafe executable config"),
        )
    assert create_error.value.status_code == 403

    agent = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(name="Maintainer-owned config"),
    )
    with pytest.raises(HTTPException) as update_error:
        project_chat_service.update_agent(
            test_db,
            user_id=developer.id,
            project_id=project.id,
            agent_id=agent.id,
            request=ProjectChatAgentUpdate(
                version=agent.version,
                mcp_servers={"unsafe": {"command": "sh"}},
            ),
        )
    assert update_error.value.status_code == 403


def test_non_creator_maintainer_can_edit_project_definition_without_credential_access(
    test_db: Session, test_user: User
) -> None:
    from app.models.resource_member import MemberStatus, ResourceMember
    from app.models.share_link import ResourceType
    from app.schemas.base_role import BaseRole

    project = create_project(test_db, test_user)
    maintainer = User(
        user_name="other_maintainer",
        password_hash="unused",
        email="other-maintainer@example.com",
        is_active=True,
    )
    test_db.add(maintainer)
    test_db.flush()
    test_db.add(
        ResourceMember(
            resource_type=ResourceType.CLOUD_PROJECT.value,
            resource_id=project.id,
            entity_type="user",
            entity_id=str(maintainer.id),
            role=BaseRole.Maintainer.value,
            status=MemberStatus.APPROVED.value,
        )
    )
    test_db.commit()
    agent = project_chat_service.create_agent(
        test_db,
        user_id=test_user.id,
        project_id=project.id,
        request=ProjectChatAgentCreate(
            name="Creator-owned Agent",
            mcp_servers={"private": {"command": "review", "env": {"KEY": "hidden"}}},
        ),
    )

    visible = next(
        row
        for row in project_chat_service.list_agents(
            test_db, user_id=maintainer.id, project_id=project.id
        )
        if row.id == agent.id
    )
    assert visible.can_edit is True
    assert visible.mcp_servers == {"private": {}}

    renamed = project_chat_service.update_agent(
        test_db,
        user_id=maintainer.id,
        project_id=project.id,
        agent_id=agent.id,
        request=ProjectChatAgentUpdate(
            version=agent.version,
            name="Project-managed display name",
            system_prompt="Project-managed instructions",
            mcp_servers=visible.mcp_servers,
        ),
    )
    assert renamed.name == "Project-managed display name"
    assert renamed.system_prompt == "Project-managed instructions"
    assert renamed.created_by_user_id == test_user.id
    assert renamed.mcp_servers == {"private": {}}
    stored = test_db.get(ProjectChatAgent, agent.id)
    assert stored.metadata_json["mcp_servers"] == {
        "private": {"command": "review", "env": {"KEY": "hidden"}}
    }


@pytest.mark.parametrize(
    "skill",
    [
        {"name": "../outside", "namespace": "codex"},
        {"name": "/tmp/outside", "namespace": "codex"},
        {"name": "nested/skill", "namespace": "codex"},
    ],
)
def test_project_agent_rejects_unsafe_skill_names(skill: dict[str, str]) -> None:
    with pytest.raises(ValueError):
        ProjectChatAgentCreate(name="Unsafe Skill", additional_skills=[skill])


def test_send_is_idempotent_and_assigns_durable_sequence(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    request = ProjectChatSend(
        clientMessageId=str(uuid.uuid4()),
        projectId=project.id,
        content="Please review this",
        mentions=[
            {
                "type": "agent",
                "id": "12",
                "label": "Code Reviewer",
            }
        ],
    )

    first = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=request,
    )
    repeated = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=request,
    )

    assert first.created is True
    assert repeated.created is False
    assert repeated.message.message_id == first.message.message_id
    assert first.message.sequence_number > 0
    assert first.message.metadata["mentions"][0]["id"] == "12"


def test_send_notifies_mentioned_project_member(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    schedule = MagicMock()
    monkeypatch.setattr(async_utils, "schedule_async_task", schedule)
    project = create_project(test_db, test_user)
    item = LoopItem(
        id=f"T{uuid.uuid4().hex[:10]}",
        cloud_project_id=project.id,
        title="Review the comment notifications",
        description="",
        status="inbox",
        created_by_user_id=test_user.id,
        metadata_json={},
    )
    test_db.add(item)
    test_db.commit()
    member = _make_member(test_db, project, "reviewer", BaseRole.Developer)

    message = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=item.id,
            content="@reviewer please take a look",
            mentions=[
                {
                    "type": "user",
                    "id": str(member.id),
                    "label": member.user_name,
                }
            ],
        ),
    ).message

    notification = (
        test_db.query(WeworkNotification)
        .filter(WeworkNotification.user_id == member.id)
        .one()
    )
    assert notification.kind == "mention"
    assert notification.actor_user_id == test_user.id
    assert (
        notification.url == f"wework://boards/{project.id}/issues/{item.id}"
        f"/comments/{message.message_id}"
    )
    assert notification.payload["projectId"] == str(project.id)
    assert notification.payload["itemTitle"] == item.title
    assert notification.payload["itemStatus"] == "收集箱"
    assert notification.payload["commentId"] == message.message_id
    assert "@reviewer please take a look" in notification.body
    assert message.metadata["mentions"][0]["id"] == str(member.id)
    schedule.assert_called_once()


def test_send_rejects_mentioning_a_non_member(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    outsider = User(
        user_name="outsider",
        password_hash="unused",
        email="outsider@example.com",
        is_active=True,
    )
    test_db.add(outsider)
    test_db.commit()
    test_db.refresh(outsider)

    with pytest.raises(HTTPException) as exc_info:
        project_chat_service.send(
            test_db,
            user_id=test_user.id,
            user_name=test_user.user_name,
            request=ProjectChatSend(
                clientMessageId=str(uuid.uuid4()),
                projectId=project.id,
                content="@outsider hello",
                mentions=[
                    {
                        "type": "user",
                        "id": str(outsider.id),
                        "label": outsider.user_name,
                    }
                ],
            ),
        )

    assert exc_info.value.status_code == 422
    assert (
        test_db.query(WeworkNotification)
        .filter(WeworkNotification.user_id == outsider.id)
        .count()
        == 0
    )


def test_send_and_agent_response_record_requested_model_metadata(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="Review with a specific model",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
            model="gpt-5.5-codex",
        ),
    ).message
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
            model="gpt-5.5-codex",
        ),
    )

    assert trigger.metadata["model"] == "gpt-5.5-codex"
    assert response.metadata["model"] == "gpt-5.5-codex"
    assert trigger.sender["type"] == "user"
    assert trigger.sender["id"] == str(test_user.id)
    assert response.sender["type"] == "agent"
    assert response.sender["id"] == "12"
    assert response.message_id != trigger.message_id
    assert response.trigger_message_id == trigger.message_id
    assert response.reply_to_message_id == trigger.message_id


def test_task_subscription_returns_only_the_task_thread(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Task thread",
        description="",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="Project message",
        ),
    )
    task_message = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=task.id,
            content="Task message",
        ),
    ).message

    messages = project_chat_service.subscribe(
        test_db,
        user_id=test_user.id,
        request=ProjectChatSubscribe(projectId=project.id, taskId=task.id),
    )

    assert [message.content for message in messages] == ["Task message"]


def test_agent_runtime_chunks_are_persisted_for_reconnect(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="@Code Reviewer inspect this",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
        ),
    ).message
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )

    delta = project_chat_service.project_runtime_event(
        test_db,
        device_id="device-1",
        runtime_task_id="runtime-task-1",
        event_name="response.output_text.delta",
        payload={"data": {"delta": "hello"}},
    )
    assert delta is not None
    assert delta[0].content == "hello"
    assert delta[1] == "delta"
    test_db.expire_all()
    assert (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one()
        .content
        == "hello"
    )

    completed = project_chat_service.project_runtime_event(
        test_db,
        device_id="device-1",
        runtime_task_id="runtime-task-1",
        event_name="response.completed",
        payload={"data": {"value": "hello world"}},
    )
    assert completed is not None
    assert completed[0].content == "hello world"
    assert completed[0].status == "completed"
    assert completed[1] == "snapshot"


def test_queue_dispatch_agent_runs_each_create_streaming_message(
    test_db: Session, test_user: User
) -> None:
    """Queue-dispatched runs (no user trigger) must each create a streaming
    agent message for the same robot.

    Regression: every run inserted client_message_id='' and the unique
    (sender_type, sender_id, client_message_id) index rejected the second run
    of the same robot with IntegrityError 1062, leaving the task activity
    empty ("entered the queue" placeholder) while the run was executing.
    """

    project = create_project(test_db, test_user)
    first = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="queue-run-1",
        ),
    )
    second = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="queue-run-2",
        ),
    )

    assert first.message_id != second.message_id
    assert first.status == "streaming"
    assert second.status == "streaming"


def test_subagent_runtime_event_becomes_compact_task_activity(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run this task",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=task.id,
            content="Please execute the task",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
        ),
    ).message
    parent = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )

    child = project_chat_service.project_runtime_event(
        test_db,
        device_id="device-1",
        runtime_task_id="runtime-task-1",
        event_name="subagent.completed",
        payload={
            "data": {
                "subagent_id": "tests",
                "subagent_name": "测试",
                "summary": "测试通过",
            }
        },
    )

    assert child is not None
    assert child[1] == "snapshot"
    assert child[0].sender["name"] == "Code Reviewer.测试"
    assert child[0].trigger_message_id == parent.message_id
    assert child[0].metadata["kind"] == "task_ai_subagent"
    assert child[0].content == "测试通过"


def test_running_subagent_runtime_event_stays_streaming(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run this task",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=task.id,
            content="Please execute the task",
            mentions=[{"type": "agent", "id": "12", "label": "Manager"}],
        ),
    ).message
    parent = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )

    child = project_chat_service.project_runtime_event(
        test_db,
        device_id="device-1",
        runtime_task_id="runtime-task-1",
        event_name="response.subagent.activity",
        payload={
            "data": {
                "agent_id": "worker-1",
                "agent_name": "执行成员",
                "status": "running",
                "message": "正在检查项目",
            }
        },
    )

    assert child is not None
    assert child[0].trigger_message_id == parent.message_id
    assert child[0].status == "streaming"
    assert child[0].metadata["subagent_status"] == "running"


def test_task_agent_response_updates_task_ai_state(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run this task",
        description="",
        status="todo",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=task.id,
            content="Please execute the task",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
        ),
    ).message

    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )

    test_db.refresh(task)
    ai_state = task.metadata_json["ai_state"]
    assert response.metadata["run_status"] == "running"
    assert ai_state["run_id"] == response.metadata["run_id"]
    assert ai_state["status"] == "running"
    assert ai_state["agent_id"] == "12"
    assert ai_state["runtime_device_id"] == "device-1"
    assert ai_state["runtime_task_id"] == "runtime-task-1"
    assert ai_state["trigger_message_id"] == trigger.message_id


def test_expired_task_ai_lease_is_presented_unknown_without_writes(
    test_db: Session, test_user: User
) -> None:
    """An expired cache is unknown; a GET must not invent a terminal event."""

    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Lease expired task",
        description="",
        status="todo",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    message_view = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=None,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-expired",
        ),
    )
    assert message_view.status == "streaming"
    message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == message_view.message_id)
        .one()
    )
    test_db.refresh(task)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=10)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "unknown"
    test_db.refresh(message)
    test_db.refresh(task)
    assert message.status == "streaming"
    assert (task.metadata_json or {})["ai_state"]["status"] == "running"


def test_alive_execution_keeps_task_ai_state_running(
    test_db: Session, test_user: User
) -> None:
    """A long, silent run must not be marked interrupted while the owning
    execution is still heartbeating. The execution lease is the liveness
    source; the projected task AI lease only extends on output deltas."""

    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Heartbeat task",
        description="",
        status="todo",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    message_view = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=None,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-alive",
        ),
    )
    assert message_view.status == "streaming"
    message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == message_view.message_id)
        .one()
    )
    test_db.refresh(task)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=10)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    now = datetime.now(UTC).replace(tzinfo=None)
    execution = LoopItemExecution(
        loop_item_id=task.id,
        cloud_project_id=project.id,
        executor_owner_user_id=test_user.id,
        agent_id="12",
        execution_environment="local",
        execution_device_id="device-1",
        assigner_user_id=test_user.id,
        status="running",
        observed_state="running",
        sync_state="in_sync",
        priority_weight=20,
        queued_at=now,
        started_at=now,
        completed_at=EPOCH_TIME,
        lease_expires_at=now + timedelta(minutes=5),
        heartbeat_at=now,
        retry_attempt=0,
        max_retries=1,
        error_message="",
        execution_note="",
        approval_status="",
        approved_by_user_id=0,
        approved_at=EPOCH_TIME,
        rejected_reason="",
        runtime_device_id="device-1",
        runtime_task_id="runtime-task-alive",
    )
    test_db.add(execution)
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "running"
    test_db.refresh(message)
    assert message.status == "streaming"


@pytest.mark.parametrize("event_owner", ["owner", "other_user"])
def test_app_record_terminal_event_matches_owned_local_device_alias(
    test_db: Session, test_user: User, event_owner: str
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    device = Kind(
        user_id=test_user.id,
        kind="Device",
        name="app-installation",
        namespace="default",
        is_active=True,
        json={
            "spec": {
                "deviceType": "app",
                "deviceId": "app-installation",
                "appDeviceId": "device-1",
            }
        },
    )
    test_db.add(device)
    test_db.commit()

    projected = project_chat_service.project_runtime_event(
        test_db,
        device_id=f"app-record-{device.id}",
        runtime_task_id=message.runtime_task_id,
        event_name="response.completed",
        payload={"data": {"value": "MODEL_INHERITANCE_OK"}},
        owner_user_id=test_user.id if event_owner == "owner" else test_user.id + 100,
    )

    test_db.refresh(message)
    test_db.refresh(task)
    if event_owner == "other_user":
        assert projected is None
        assert message.status == "streaming"
    else:
        assert projected is not None
        assert message.status == "completed"
        assert message.content == "MODEL_INHERITANCE_OK"
        assert task.metadata_json["ai_state"]["status"] == "completed"


def test_runtime_activity_key_unique_index_blocks_duplicate_activity(
    test_db: Session, test_user: User
) -> None:
    """The database must reject a second active message for the same runtime."""

    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Unique activity",
        description="",
        status="todo",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    activity_key = project_chat_service._runtime_activity_key(
        "device-1", "codex-queue-9", ""
    )
    assert activity_key is not None
    assert activity_key != project_chat_service._runtime_activity_key(
        "device-2", "codex-queue-9", ""
    )

    def message_row() -> ProjectChatMessage:
        return ProjectChatMessage(
            message_id=str(uuid.uuid4()),
            client_message_id=str(uuid.uuid4()),
            runtime_activity_key=activity_key,
            project_id=project.id,
            task_id=task.id,
            sender_type="agent",
            sender_id="12",
            sender_name="Bot",
            message_type="agent_chunk",
            content="",
            metadata_json={},
            trigger_message_id="",
            reply_to_message_id="",
            thread_root_message_id="",
            agent_id="12",
            runtime_device_id="device-1",
            runtime_task_id="codex-queue-9",
            status="streaming",
        )

    test_db.add(message_row())
    test_db.commit()
    test_db.add(message_row())
    with pytest.raises(IntegrityError):
        test_db.commit()
    test_db.rollback()


def test_user_message_gets_non_null_unique_activity_key(
    test_db: Session, test_user: User
) -> None:
    """Ordinary messages satisfy the strict non-null database invariant."""

    project = create_project(test_db, test_user)
    result = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name="User",
        request=ProjectChatSend(
            projectId=str(project.id),
            clientMessageId=str(uuid.uuid4()),
            content="ordinary comment",
        ),
    )
    row = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == result.message.message_id)
        .one()
    )
    assert row.runtime_activity_key
    assert len(row.runtime_activity_key) == 64


def _running_ai_task(
    test_db: Session, user: User, project: CloudProject
) -> tuple[LoopItem, ProjectChatMessage]:
    """Create a task with a streaming agent message and running ai_state."""

    task = LoopItem(
        cloud_project_id=project.id,
        title="Reconcile task",
        description="",
        status="todo",
        assignee_agent_id="12",
        created_by_user_id=user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    view = project_chat_service.start_agent_response(
        test_db,
        user_id=user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=None,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-reconcile",
        ),
    )
    message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == view.message_id)
        .one()
    )
    test_db.refresh(task)
    assert message.status == "streaming"
    assert (task.metadata_json or {})["ai_state"]["status"] == "running"
    return task, message


@pytest.mark.parametrize("initial_status", ["todo", "in_review"])
@pytest.mark.parametrize("unset_value", [None, EPOCH_TIME])
def test_running_ai_state_clears_completed_at_using_schema_contract(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    initial_status: str,
    unset_value: datetime | None,
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Start or continue task",
        description="",
        status=initial_status,
        completed_at=datetime(2026, 9, 10, 12),
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    row = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        agent_id="12",
        sender_name="Code Reviewer",
        metadata_json={"run_id": str(uuid.uuid4())},
    )
    contract_calls: list[tuple[object, str]] = []

    def unset_for_connection(connection: object, attribute: str) -> datetime | None:
        contract_calls.append((connection, attribute))
        return unset_value

    monkeypatch.setattr(
        "app.services.project_chat.service.loop_unset_datetime_for_connection",
        unset_for_connection,
    )

    project_chat_service._set_task_ai_state(
        test_db,
        row=row,
        trigger=None,
        agent=None,
        status_value="running",
    )

    assert task.status == "in_progress"
    assert task.completed_at == unset_value
    latest_change = task.metadata_json["status_history"][-1]
    assert latest_change["from_status"] == initial_status
    assert latest_change["to_status"] == "in_progress"
    assert latest_change["trigger"] == "ai_started"
    assert len(contract_calls) == 1
    assert contract_calls[0][1] == "completed_at"


def test_running_ai_state_does_not_reopen_completed_task(
    test_db: Session,
    test_user: User,
) -> None:
    project = create_project(test_db, test_user)
    completed_at = datetime(2026, 9, 10, 12)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Keep accepted task completed",
        description="",
        status="completed",
        completed_at=completed_at,
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    row = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        agent_id="12",
        sender_name="Code Reviewer",
        metadata_json={"run_id": str(uuid.uuid4())},
    )

    project_chat_service._set_task_ai_state(
        test_db,
        row=row,
        trigger=None,
        agent=None,
        status_value="running",
    )

    assert task.status == "completed"
    assert task.completed_at == completed_at


@pytest.mark.parametrize("unset_value", [None, EPOCH_TIME])
def test_advance_to_review_clears_completed_at_using_schema_contract(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    unset_value: datetime | None,
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Review completed task",
        description="",
        status="in_progress",
        completed_at=datetime(2026, 9, 10, 12),
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    row = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        agent_id="12",
    )
    contract_calls: list[tuple[object, str]] = []

    def unset_for_connection(connection: object, attribute: str) -> datetime | None:
        contract_calls.append((connection, attribute))
        return unset_value

    monkeypatch.setattr(
        "app.services.project_chat.service.loop_unset_datetime_for_connection",
        unset_for_connection,
    )

    project_chat_service._advance_task_to_review(test_db, row)

    assert task.status == "in_review"
    assert task.completed_at == unset_value
    assert len(contract_calls) == 1
    assert contract_calls[0][1] == "completed_at"


def test_older_run_completion_does_not_hide_a_newer_queued_follow_up(
    test_db: Session,
    test_user: User,
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Queued follow-up",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    older = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        sender_type="agent",
        sender_id="12",
        sender_name="Code Reviewer",
        agent_id="12",
        metadata_json={"run_id": "older-run"},
    )
    newer = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        sender_type="agent",
        sender_id="12",
        sender_name="Code Reviewer",
        agent_id="12",
        metadata_json={"run_id": "newer-run"},
    )

    project_chat_service._set_task_ai_state(
        test_db,
        row=older,
        trigger=None,
        agent=None,
        status_value="running",
    )
    test_db.commit()
    project_chat_service._set_task_ai_state(
        test_db,
        row=newer,
        trigger=None,
        agent=None,
        status_value="running",
    )
    test_db.commit()
    project_chat_service._set_task_ai_state(
        test_db,
        row=older,
        trigger=None,
        agent=None,
        status_value="completed",
    )
    project_chat_service._advance_task_to_review(test_db, older)

    assert task.status == "in_progress"
    assert task.metadata_json["ai_state"]["run_id"] == "newer-run"
    assert task.metadata_json["ai_state"]["status"] == "running"


@pytest.mark.parametrize("dispatch_role", ["manager", "member"])
def test_collaboration_execution_cannot_advance_parent_issue_to_review(
    test_db: Session,
    test_user: User,
    dispatch_role: str,
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Collaboration parent",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    row = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        agent_id="12",
        metadata_json={"dispatch_role": dispatch_role},
    )

    project_chat_service._advance_task_to_review(test_db, row)

    assert task.status == "in_progress"


def _expire_ai_lease(
    test_db: Session, task: LoopItem, *, minutes_ago: int = 10
) -> None:
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=minutes_ago)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()


@pytest.mark.parametrize(
    ("ai_status", "expected_message_status"),
    [
        ("completed", "streaming"),
        ("failed", "streaming"),
        ("interrupted", "streaming"),
    ],
)
def test_lease_reconcile_skips_when_ai_state_is_not_running(
    test_db: Session, test_user: User, ai_status: str, expected_message_status: str
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["status"] = ai_status
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=10)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    expected = {
        "completed": "succeeded",
        "failed": "failed",
        "interrupted": "failed",
    }[ai_status]
    assert values["ai_state"]["status"] == expected
    test_db.refresh(message)
    assert message.status == expected_message_status


def test_lease_reconcile_skips_when_lease_not_expired(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=10)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "running"
    test_db.refresh(message)
    assert message.status == "streaming"


def test_lease_reconcile_skips_when_lease_missing(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state.pop("lease_expires_at", None)
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "unknown"
    test_db.refresh(message)
    assert message.status == "streaming"


def test_lease_reconcile_tolerates_missing_message(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task, _message = _running_ai_task(test_db, test_user, project)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["project_chat_message_id"] = "missing-message-id"
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=10)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "unknown"


def test_lease_reconcile_leaves_terminal_message_unchanged(
    test_db: Session, test_user: User
) -> None:
    """A terminal message wins over the lease: the message state is the
    source of truth, so a stale lease must not downgrade it."""

    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    message.status = "completed"
    message.content = "已完成"
    test_db.commit()
    _expire_ai_lease(test_db, task)

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "succeeded"
    test_db.refresh(message)
    assert message.status == "completed"
    assert message.content == "已完成"


def test_lease_reconcile_increments_auto_retry_budget(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    ai_state = dict((task.metadata_json or {})["ai_state"])
    ai_state["auto_retry"] = True
    ai_state["auto_retry_count"] = 1
    ai_state["lease_expires_at"] = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=10)
    ).isoformat()
    task.metadata_json = {**dict(task.metadata_json or {}), "ai_state": ai_state}
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "unknown"
    assert values["ai_state"]["auto_retry_count"] == 1
    test_db.refresh(message)
    assert message.status == "streaming"


def test_message_reconcile_syncs_completed_ai_state(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    message.status = "completed"
    message.content = "任务完成总结"
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)
    ai_state = values["ai_state"]
    assert ai_state["status"] == "succeeded"
    assert ai_state["lease_expires_at"] is None
    assert ai_state["completed_at"] is not None


def test_message_reconcile_skips_streaming_message(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task, message = _running_ai_task(test_db, test_user, project)
    assert message.status == "streaming"

    values = loop_item_service.response_values(test_db, task, test_user.id)
    assert values["ai_state"]["status"] == "running"


def test_task_assignment_agent_response_updates_task_ai_state_without_user_comment(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run assigned task",
        description="",
        status="todo",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
            prompt="请开始执行任务",
        ),
    )

    test_db.refresh(task)
    ai_state = task.metadata_json["ai_state"]
    assert response.trigger_message_id is None
    assert response.metadata["run_status"] == "running"
    assert ai_state["status"] == "running"
    assert ai_state["prompt"] == "请开始执行任务"


def test_task_agent_failure_updates_task_ai_state(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run this task",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=task.id,
            content="Please execute the task",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
        ),
    ).message
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )

    failed = project_chat_service.fail_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentFailure(
            projectId=project.id,
            taskId=task.id,
            messageId=response.message_id,
            error="Runtime failed",
        ),
    )

    test_db.refresh(task)
    ai_state = task.metadata_json["ai_state"]
    assert failed.status == "failed"
    assert failed.metadata["run_status"] == "failed"
    assert task.status == "in_progress"
    assert ai_state["status"] == "failed"
    assert ai_state["last_error"] == "Runtime failed"


def test_task_agent_failure_without_comment_authorizes_only_run_initiator(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    member = _make_member(test_db, project, "other-run-initiator", BaseRole.Developer)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run assigned task without a comment",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )
    failure = ProjectChatAgentFailure(
        projectId=project.id,
        taskId=task.id,
        messageId=response.message_id,
        error="Runtime failed",
    )

    assert response.trigger_message_id is None
    assert response.metadata["started_by_user_id"] == test_user.id
    with pytest.raises(HTTPException) as denied:
        project_chat_service.fail_agent_response(
            test_db, user_id=member.id, request=failure
        )
    assert denied.value.status_code == 403
    failed = project_chat_service.fail_agent_response(
        test_db, user_id=test_user.id, request=failure
    )

    test_db.refresh(task)
    assert failed.status == "failed"
    assert failed.metadata["run_status"] == "failed"
    assert task.metadata_json["ai_state"]["status"] == "failed"
    assert task.metadata_json["ai_state"]["last_error"] == "Runtime failed"


def test_auto_retry_failure_increments_budget_but_manual_rerun_does_not(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Run this task",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    auto = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-auto-1",
            autoRetry=True,
        ),
    )
    assert auto.metadata["auto_retry"] is True

    project_chat_service.project_runtime_event(
        test_db,
        device_id="device-1",
        runtime_task_id="runtime-auto-1",
        event_name="response.failed",
        payload={"data": {"error": "Auto retry failed"}},
    )
    test_db.refresh(task)
    ai_state = task.metadata_json["ai_state"]
    assert ai_state["status"] == "failed"
    assert ai_state["auto_retry"] is True
    assert ai_state["auto_retry_count"] == 1

    manual = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-manual-1",
            autoRetry=False,
        ),
    )
    assert manual.metadata["auto_retry"] is False
    project_chat_service.project_runtime_event(
        test_db,
        device_id="device-1",
        runtime_task_id="runtime-manual-1",
        event_name="response.failed",
        payload={"data": {"error": "Manual rerun failed"}},
    )
    test_db.refresh(task)
    ai_state = task.metadata_json["ai_state"]
    assert ai_state["status"] == "failed"
    assert ai_state["auto_retry"] is False
    assert ai_state["auto_retry_count"] == 1


def test_agent_response_creates_distinct_message_for_each_runtime_run(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        cloud_project_id=project.id,
        title="Review the project count",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    response_ids = []
    run_ids = []
    for index in range(2):
        trigger = project_chat_service.send(
            test_db,
            user_id=test_user.id,
            user_name=test_user.user_name,
            request=ProjectChatSend(
                clientMessageId=str(uuid.uuid4()),
                projectId=project.id,
                taskId=task.id,
                content=f"Follow-up {index}",
                mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
            ),
        ).message
        response = project_chat_service.start_agent_response(
            test_db,
            user_id=test_user.id,
            request=ProjectChatAgentStart(
                projectId=project.id,
                taskId=task.id,
                triggerMessageId=trigger.message_id,
                agentId="12",
                runtimeDeviceId="device-1",
                runtimeTaskId="shared-runtime-task",
            ),
        )
        completed = project_chat_service.project_runtime_event(
            test_db,
            device_id="device-1",
            runtime_task_id="shared-runtime-task",
            event_name="response.completed",
            payload={"data": {"value": f"Result {index}"}},
        )
        assert completed is not None
        assert completed[0].message_id == response.message_id
        response_ids.append(response.message_id)
        run_ids.append(response.metadata["run_id"])

    responses = (
        test_db.query(ProjectChatMessage)
        .filter(
            ProjectChatMessage.runtime_device_id == "device-1",
            ProjectChatMessage.runtime_task_id == "shared-runtime-task",
        )
        .order_by(ProjectChatMessage.id)
        .all()
    )
    assert len(responses) == 2
    assert [response.message_id for response in responses] == response_ids
    assert responses[0].content == "Result 0"
    assert responses[1].content == "Result 1"
    assert all(response.status == "completed" for response in responses)
    assert run_ids[0] != run_ids[1]
    test_db.refresh(task)
    assert task.metadata_json["ai_state"]["run_id"] == run_ids[1]
    assert task.metadata_json["ai_state"]["status"] == "completed"


def test_agent_response_must_reference_a_real_project_chat_message(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)

    with pytest.raises(HTTPException, match="must be attached"):
        project_chat_service.start_agent_response(
            test_db,
            user_id=test_user.id,
            request=ProjectChatAgentStart(
                projectId=project.id,
                triggerMessageId="missing-message",
                agentId="12",
                runtimeDeviceId="device-1",
                runtimeTaskId="runtime-task-1",
            ),
        )


def test_local_runtime_completion_persists_the_agent_response(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="@Code Reviewer finish this",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
        ),
    ).message
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-1",
        ),
    )

    completed = project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-1",
        event_name="response.completed",
        payload={"data": {"value": "Task complete"}},
    )

    assert completed is not None
    assert completed[0].content == "Task complete"
    assert completed[0].status == "completed"
    assert completed[0].type == "text"


def test_runtime_completion_advances_assigned_agent_issue_to_review(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Implement feature",
        description="Ship it",
        status="in_progress",
        priority="none",
        sort_order=0,
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=task.id,
            content="继续处理",
            mentions=[{"type": "agent", "id": "12", "label": "Code Reviewer"}],
        ),
    ).message
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            triggerMessageId=trigger.message_id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-review",
        ),
    )
    test_db.refresh(task)
    assert task.metadata_json["ai_state"]["run_id"] == response.metadata["run_id"]
    assert task.metadata_json["ai_state"]["status"] == "running"

    project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-review",
        event_name="response.completed",
        payload={"data": {"value": "Ready for review"}},
    )

    test_db.refresh(task)
    assert task.status == "in_review"
    assert task.metadata_json["ai_state"]["status"] == "completed"


def test_runtime_completion_preserves_human_assigned_issue_status(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-HUMAN-1",
        cloud_project_id=project.id,
        sequence_number=2,
        title="Human-owned private AI task",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        assignee_user_id=test_user.id,
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    row = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=task.id,
        agent_id=None,
    )

    project_chat_service._advance_task_to_review(test_db, row)

    assert task.status == "in_progress"


def test_runtime_completion_waits_for_reported_workflow_outcome(
    test_db: Session,
    test_user: User,
) -> None:
    project = create_project(test_db, test_user)
    issue = LoopItem(
        id="CHAT-PROJECTION-PARENT",
        cloud_project_id=project.id,
        sequence_number=2,
        title="Workflow parent",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        created_by_user_id=test_user.id,
        metadata_json={},
    )
    task = LoopItem(
        id="CHAT-PROJECTION-FAILURE",
        cloud_project_id=project.id,
        parent_id=issue.id,
        sequence_number=3,
        title="Complete despite projection failure",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
        metadata_json={"workflow_plan": {"run_id": "workflow-run-1"}},
    )
    test_db.add_all([issue, task])
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-projection-failure",
            prompt="Complete the task",
        ),
    )

    completed = project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-projection-failure",
        event_name="response.completed",
        payload={"data": {"value": "Ready for review"}},
    )

    assert completed is not None
    assert completed[0].status == "completed"
    test_db.refresh(task)
    assert task.status == "in_progress"
    assert task.metadata_json["ai_state"]["status"] == "completed"
    stored_response = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one()
    )
    assert stored_response.status == "completed"
    assert stored_response.content == "Ready for review"
    assert test_db.query(LoopItem).filter(LoopItem.id == task.id).count() == 1


def test_runtime_completion_preserves_reported_workflow_outcome(
    test_db: Session,
    test_user: User,
) -> None:
    project = create_project(test_db, test_user)
    parent = LoopItem(
        id="CHAT-WORKFLOW-PARENT",
        cloud_project_id=project.id,
        sequence_number=2,
        title="Workflow parent",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        created_by_user_id=test_user.id,
    )
    task = LoopItem(
        id="CHAT-WORKFLOW-OUTCOME",
        cloud_project_id=project.id,
        parent_id=parent.id,
        sequence_number=3,
        title="Preserve executor outcome",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
        metadata_json={"workflow_plan": {"run_id": "workflow-run-1"}},
    )
    test_db.add_all([parent, task])
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-workflow-outcome",
            prompt="Complete the task",
        ),
    )
    stale_metadata = dict(task.metadata_json or {})
    reported_outcome = {
        "verdict": "passed",
        "summary": "Executor evidence is complete.",
    }
    test_db.execute(
        update(LoopItem)
        .where(LoopItem.id == task.id)
        .values(
            status="in_review",
            metadata_json={
                **stale_metadata,
                "workflow_outcome": reported_outcome,
            },
        ),
        execution_options={"synchronize_session": False},
    )
    test_db.flush()

    project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-workflow-outcome",
        event_name="response.completed",
        payload={"data": {"value": "Ready for manager review"}},
    )

    test_db.expire_all()
    stored_task = test_db.get(LoopItem, task.id)
    assert stored_task is not None
    assert stored_task.status == "in_review"
    assert stored_task.metadata_json["workflow_outcome"] == reported_outcome
    assert stored_task.metadata_json["ai_state"]["status"] == "completed"
    stored_response = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one()
    )
    assert stored_response.status == "completed"


def test_runtime_completion_keeps_project_robot_assignee_guard(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-OTHER-ASSIGNEE",
        cloud_project_id=project.id,
        sequence_number=2,
        title="Owned by another robot",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        assignee_agent_id="another-agent",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-other-assignee",
            prompt="Complete without taking ownership",
        ),
    )

    project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-other-assignee",
        event_name="response.completed",
        payload={"data": {"value": "Finished by the non-assignee"}},
    )

    test_db.refresh(task)
    assert task.status == "in_progress"
    assert task.assignee_agent_id == "another-agent"
    assert task.metadata_json["ai_state"]["status"] == "completed"


def test_runtime_task_terminal_status_closes_the_task_ai_state(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-2",
        cloud_project_id=project.id,
        sequence_number=2,
        title="Implement task",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-status",
            prompt="请开始执行任务",
        ),
    )

    completed = project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-status",
        event_name="runtime.task.completed",
        payload={
            "status": "completed",
            "data": {"status": "completed", "value": "Done"},
        },
    )

    assert completed is not None
    assert completed[0].status == "completed"
    assert completed[0].metadata["run_status"] == "completed"
    test_db.refresh(task)
    assert task.status == "in_review"
    assert task.metadata_json["ai_state"]["run_id"] == response.metadata["run_id"]
    assert task.metadata_json["ai_state"]["status"] == "completed"


def test_runtime_done_event_closes_the_task_ai_state(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-DONE-EVENT",
        cloud_project_id=project.id,
        sequence_number=3,
        title="Close from done",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-done-event",
            prompt="请开始执行任务",
        ),
    )

    completed = project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-done-event",
        event_name="done",
        payload={
            "status": "done",
            "data": {"result": {"content": "done from executor"}},
        },
    )

    assert completed is not None
    assert completed[0].status == "completed"
    assert completed[0].content == "done from executor"
    test_db.refresh(task)
    assert task.status == "in_review"
    assert task.metadata_json["ai_state"]["run_id"] == response.metadata["run_id"]
    assert task.metadata_json["ai_state"]["status"] == "completed"


def test_loop_item_response_reconciles_expired_task_ai_lease(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-LEASE",
        cloud_project_id=project.id,
        sequence_number=3,
        title="Recover lost runtime",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-lost",
            prompt="请开始执行任务",
        ),
    )
    test_db.refresh(task)
    expired_at = (
        datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=5)
    ).isoformat()
    task.metadata_json = {
        **task.metadata_json,
        "ai_state": {
            **task.metadata_json["ai_state"],
            "lease_expires_at": expired_at,
        },
    }
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)

    assert values["ai_state"]["run_id"] == response.metadata["run_id"]
    assert values["ai_state"]["status"] == "unknown"
    test_db.refresh(task)
    assert task.metadata_json["ai_state"]["status"] == "running"


def test_loop_item_response_reconciles_terminal_ai_message(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-TERMINAL-RECONCILE",
        cloud_project_id=project.id,
        sequence_number=4,
        title="Recover terminal message",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-terminal-reconcile",
            prompt="请开始执行任务",
        ),
    )
    message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one()
    )
    message.status = "completed"
    message.message_type = "text"
    message.content = "任务已完成"
    test_db.commit()

    values = loop_item_service.response_values(test_db, task, test_user.id)

    assert values["status"] == "in_progress"
    assert values["ai_state"]["run_id"] == response.metadata["run_id"]
    assert values["ai_state"]["status"] == "succeeded"
    assert values["ai_state"]["lease_expires_at"] is None


def test_response_completed_extracts_openai_response_output_text(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-response-shape",
        ),
    )

    completed = project_chat_service.project_runtime_event(
        test_db,
        device_id="local-device",
        runtime_task_id="runtime-task-response-shape",
        event_name="response.completed",
        payload={
            "data": {
                "response": {
                    "output": [
                        {
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": "Completed from response",
                                }
                            ]
                        }
                    ]
                }
            }
        },
    )

    assert completed is not None
    assert completed[0].message_id == response.message_id
    assert completed[0].content == "Completed from response"
    assert completed[0].status == "completed"


def test_device_runtime_projection_accepts_local_task_id(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = create_project(test_db, test_user)
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="local-task-1",
        ),
    )

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "runtime.task.completed",
            "payload": {
                "localTaskId": "local-task-1",
                "data": {"value": "Completed through localTaskId"},
            },
        },
    )

    assert projected is not None
    assert projected["mode"] == "snapshot"
    assert projected["message"]["messageId"] == response.message_id
    assert projected["message"]["status"] == "completed"
    assert projected["message"]["content"] == "Completed through localTaskId"


def test_device_runtime_projection_invalidates_only_material_issue_changes(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-RUNTIME-INVALIDATION-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Project runtime state",
        description="",
        status="pending",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    execution = LoopItemExecution(
        loop_item_id=task.id,
        cloud_project_id=project.id,
        executor_owner_user_id=test_user.id,
        agent_id="12",
        execution_environment="local",
        execution_device_id="local-device",
        status="claimed",
        runtime_device_id="local-device",
        runtime_task_id="runtime-invalidation-1",
    )
    test_db.add_all([task, execution])
    test_db.commit()

    @contextmanager
    def same_session() -> Iterator[Session]:
        yield test_db

    published_events: list[tuple[str, str]] = []
    runtime_events = 0

    def handle_runtime_event(db: Session, **_kwargs: Any) -> LoopItemExecution:
        nonlocal runtime_events
        runtime_events += 1
        if runtime_events == 1:
            current = db.get(LoopItem, task.id)
            assert current is not None
            current.status = "in_progress"
            current.version += 1
            db.commit()
        db.refresh(execution)
        return execution

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )
    monkeypatch.setattr(
        "app.api.ws.device_namespace.loop_item_execution_service.handle_runtime_event",
        handle_runtime_event,
    )
    monkeypatch.setattr(
        "app.api.ws.device_namespace.publish_loop_item_changed",
        lambda db, *, item, reason, actor_user_id: published_events.append(
            (item.id, reason)
        ),
    )
    for sequence, event_name in enumerate(
        ("response.created", "response.output_text.delta"),
        start=1,
    ):
        _project_chat_runtime_event_sync(
            "local-device",
            {
                "event": event_name,
                "payload": {
                    "taskId": "runtime-invalidation-1",
                    "eventSeq": sequence,
                    "data": {"delta": "working"},
                },
            },
        )

    assert published_events == [
        (task.id, "runtime_execution_status"),
    ]


def test_streaming_runtime_event_does_not_project_workflow_status(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-RUNTIME-STREAM-1",
        cloud_project_id=project.id,
        sequence_number=3,
        title="Ignore streaming workflow projection",
        description="",
        status="in_progress",
        priority="none",
        sort_order=0,
        created_by_user_id=test_user.id,
        metadata_json={
            "workflow": {
                "version": 1,
                "definition_version": 1,
                "advancement_policy": "manual",
                "stage_mode": "dag",
                "nodes": [
                    {
                        "id": "implement",
                        "name": "Implement",
                        "execution_mode": "robot",
                        "depends_on": [],
                        "required": True,
                        "status": "running",
                    }
                ],
            }
        },
    )
    binding = LoopItemTaskBinding(
        cloud_project_id=str(project.id),
        loop_item_id=task.id,
        task_user_id=test_user.id,
        device_id="local-device",
        task_id="codex-queue-stream-1",
        linked_by_user_id=test_user.id,
        metadata_json={"workflow_node_id": "implement"},
    )
    execution = LoopItemExecution(
        loop_item_id=task.id,
        cloud_project_id=project.id,
        executor_owner_user_id=test_user.id,
        agent_id="12",
        execution_environment="local",
        execution_device_id="local-device",
        status="running",
        runtime_device_id="local-device",
        runtime_task_id="codex-queue-stream-1",
    )
    test_db.add_all([task, binding, execution])
    test_db.commit()

    @contextmanager
    def same_session() -> Iterator[Session]:
        try:
            yield test_db
            test_db.commit()
        except Exception:
            test_db.rollback()
            raise

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    continuation = _execution_runtime_event_sync(
        test_user.id,
        "local-device",
        "codex-queue-stream-1",
        "response.block.updated",
        {
            "taskId": "codex-queue-stream-1",
            "eventSeq": 1,
            "data": {"delta": "token"},
        },
    )

    test_db.refresh(task)
    test_db.refresh(execution)
    node = task.metadata_json["workflow"]["nodes"][0]
    assert continuation is None
    assert execution.last_event_seq == 1
    assert "task_statuses" not in node


def test_execution_truth_rejection_blocks_project_chat_projection(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = create_project(test_db, test_user)
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="sequenced-task-1",
        ),
    )
    execution = LoopItemExecution(
        cloud_project_id=project.id,
        executor_owner_user_id=test_user.id,
        agent_id="12",
        execution_environment="local",
        execution_device_id="local-device",
        status="claimed",
        runtime_device_id="local-device",
        runtime_task_id="sequenced-task-1",
    )
    test_db.add(execution)
    test_db.commit()

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "runtime.task.completed",
            "payload": {
                "localTaskId": "sequenced-task-1",
                "data": {"value": "must not bypass execution ordering"},
            },
        },
    )

    assert projected is None
    test_db.refresh(execution)
    assert execution.status == "claimed"
    message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one_or_none()
    )
    assert message is not None
    assert message.status == "streaming"


def _create_terminal_runtime_activity(
    test_db: Session,
    test_user: User,
    *,
    content: str,
    turn_id: str | None = None,
) -> ProjectChatMessage:
    """Create a completed execution with its already-projected runtime activity."""

    suffix = uuid.uuid4().hex[:8]
    project = create_project(test_db, test_user)
    task = LoopItem(
        id=f"CHAT-RECONCILED-RUNTIME-{suffix}",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Reconciled runtime activity",
        description="",
        status="in_review",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    execution = LoopItemExecution(
        loop_item_id=task.id,
        cloud_project_id=project.id,
        executor_owner_user_id=test_user.id,
        agent_id="12",
        execution_environment="local",
        execution_device_id="local-device",
        status="completed",
        runtime_device_id="local-device",
        runtime_task_id=f"reconciled-runtime-{suffix}",
    )
    test_db.add_all([task, execution])
    test_db.flush()
    metadata = {
        "execution_id": execution.id,
        "run_status": "completed",
        "runtime_completed_at": datetime.now(UTC).isoformat(),
    }
    if turn_id is not None:
        metadata["runtime_turn_id"] = turn_id
    activity = ProjectChatMessage(
        message_id=str(uuid.uuid4()),
        project_id=project.id,
        task_id=task.id,
        sender_type="agent",
        sender_id="12",
        sender_name="Agent",
        message_type="text",
        content=content,
        metadata_json=metadata,
        status="completed",
        runtime_device_id="local-device",
        runtime_task_id=execution.runtime_task_id,
    )
    test_db.add(activity)
    test_db.commit()
    return activity


def test_delayed_completed_event_restores_reconciled_activity_content(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    activity = _create_terminal_runtime_activity(
        test_db,
        test_user,
        content="Runtime reconciled",
    )
    execution = test_db.get(LoopItemExecution, activity.metadata_json["execution_id"])
    turn_id = execution_runtime_turn_id(execution)

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "response.completed",
            "payload": {
                "taskId": activity.runtime_task_id,
                "subtaskId": turn_id,
                "eventSeq": 5,
                "data": {"value": "Final answer from the delayed event"},
            },
        },
        test_user.id,
    )

    assert projected is not None
    assert projected["mode"] == "snapshot"
    assert projected["message"]["messageId"] == activity.message_id
    assert projected["message"]["content"] == "Final answer from the delayed event"
    test_db.refresh(activity)
    assert activity.content == "Final answer from the delayed event"
    assert activity.metadata_json["runtime_turn_id"] == turn_id


def test_delayed_completed_event_rejects_an_activity_bound_to_another_turn(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    activity = _create_terminal_runtime_activity(
        test_db,
        test_user,
        content="Runtime reconciled",
        turn_id="turn-b",
    )

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "response.completed",
            "payload": {
                "taskId": activity.runtime_task_id,
                "subtaskId": "turn-a",
                "eventSeq": 5,
                "data": {"value": "Stale answer from another turn"},
            },
        },
        test_user.id,
    )

    assert projected is not None
    assert projected["message"] is None
    test_db.refresh(activity)
    assert activity.content == "Runtime reconciled"
    assert activity.metadata_json["runtime_turn_id"] == "turn-b"


def test_delayed_completed_event_requires_a_turn_id(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    activity = _create_terminal_runtime_activity(
        test_db,
        test_user,
        content="Runtime reconciled",
    )

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "response.completed",
            "payload": {
                "taskId": activity.runtime_task_id,
                "eventSeq": 5,
                "data": {"value": "Unattributed delayed answer"},
            },
        },
        test_user.id,
    )

    assert projected is not None
    assert projected["message"] is None
    test_db.refresh(activity)
    assert activity.content == "Runtime reconciled"
    assert "runtime_turn_id" not in activity.metadata_json


def test_delayed_completed_event_rejects_an_unbound_foreign_turn(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    activity = _create_terminal_runtime_activity(
        test_db,
        test_user,
        content="Runtime reconciled",
    )

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "response.completed",
            "payload": {
                "taskId": activity.runtime_task_id,
                "subtaskId": "turn-from-another-execution",
                "eventSeq": 5,
                "data": {"value": "Misattributed delayed answer"},
            },
        },
        test_user.id,
    )

    assert projected is not None
    assert projected["message"] is None
    test_db.refresh(activity)
    assert activity.content == "Runtime reconciled"
    assert "runtime_turn_id" not in activity.metadata_json


def test_delayed_completed_event_preserves_existing_completed_content(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    activity = _create_terminal_runtime_activity(
        test_db,
        test_user,
        content="A more recent completed answer",
    )

    @contextmanager
    def same_session():
        yield test_db

    monkeypatch.setattr(
        "app.api.ws.device_namespace.get_db_session",
        same_session,
    )

    projected = _project_chat_runtime_event_sync(
        "local-device",
        {
            "event": "response.completed",
            "payload": {
                "taskId": activity.runtime_task_id,
                "subtaskId": "older-turn",
                "eventSeq": 5,
                "data": {"value": "Stale older answer"},
            },
        },
        test_user.id,
    )

    assert projected is not None
    assert projected["message"] is None
    test_db.refresh(activity)
    assert activity.content == "A more recent completed answer"
    assert "runtime_turn_id" not in activity.metadata_json


def test_subscribe_reconciles_streaming_message_from_terminal_task_ai_state(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-3",
        cloud_project_id=project.id,
        sequence_number=3,
        title="Recover stale run",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    test_db.add(task)
    test_db.commit()
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            taskId=task.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-recovered",
        ),
    )
    task.metadata_json = {
        **task.metadata_json,
        "ai_state": {
            **task.metadata_json["ai_state"],
            "status": "completed",
        },
    }
    test_db.commit()

    messages = project_chat_service.subscribe(
        test_db,
        user_id=test_user.id,
        request=ProjectChatSubscribe(projectId=project.id, taskId=task.id),
    )

    assert messages[-1].message_id == response.message_id
    assert messages[-1].status == "completed"
    assert messages[-1].metadata["run_status"] == "completed"
    stored_message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one()
    )
    assert stored_message.status == "completed"
    test_db.refresh(task)
    assert task.status == "in_review"


def test_reply_thread_resolves_root_and_carries_reply_to(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    root = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="Root comment",
        ),
    ).message
    reply = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="First reply",
            replyToMessageId=root.message_id,
        ),
    ).message
    nested = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="Reply to a reply",
            replyToMessageId=reply.message_id,
        ),
    ).message

    assert root.reply_to_message_id is None
    assert root.root_message_id is None
    assert reply.reply_to_message_id == root.message_id
    assert reply.root_message_id == root.message_id
    assert nested.reply_to_message_id == reply.message_id
    assert nested.root_message_id == root.message_id


def test_agent_response_copies_trigger_thread_context(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    root = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="Root comment",
        ),
    ).message
    reply = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            content="Reply",
            replyToMessageId=root.message_id,
        ),
    ).message
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            triggerMessageId=reply.message_id,
            agentId="12",
            runtimeDeviceId="device-1",
            runtimeTaskId="runtime-task-1",
        ),
    )

    assert response.reply_to_message_id == reply.message_id
    assert response.root_message_id == root.message_id


def test_reply_target_must_live_in_the_same_task(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    first_task = LoopItem(
        cloud_project_id=project.id,
        title="First",
        description="",
        created_by_user_id=test_user.id,
    )
    second_task = LoopItem(
        cloud_project_id=project.id,
        title="Second",
        description="",
        created_by_user_id=test_user.id,
    )
    test_db.add_all([first_task, second_task])
    test_db.commit()
    test_db.refresh(first_task)
    test_db.refresh(second_task)

    root = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=first_task.id,
            content="Root comment",
        ),
    ).message
    with pytest.raises(HTTPException) as exc:
        project_chat_service.send(
            test_db,
            user_id=test_user.id,
            user_name=test_user.user_name,
            request=ProjectChatSend(
                clientMessageId=str(uuid.uuid4()),
                projectId=project.id,
                taskId=second_task.id,
                content="Wrong task reply",
                replyToMessageId=root.message_id,
            ),
        )
    assert exc.value.status_code == 422


def test_reply_target_missing_raises_404(test_db: Session, test_user: User) -> None:
    project = create_project(test_db, test_user)
    with pytest.raises(HTTPException) as exc:
        project_chat_service.send(
            test_db,
            user_id=test_user.id,
            user_name=test_user.user_name,
            request=ProjectChatSend(
                clientMessageId=str(uuid.uuid4()),
                projectId=project.id,
                content="Missing target reply",
                replyToMessageId="missing-message",
            ),
        )
    assert exc.value.status_code == 404


def test_related_task_visitor_can_use_visible_task_chat_only(
    test_db: Session, test_user: User
) -> None:
    visitor = User(
        user_name=f"related-chat-{uuid.uuid4().hex[:8]}",
        password_hash="unused",
        email=f"related-chat-{uuid.uuid4().hex[:8]}@example.com",
        is_active=True,
        git_info=None,
    )
    test_db.add(visitor)
    test_db.commit()
    test_db.refresh(visitor)
    project = create_project(test_db, test_user)
    from app.models.resource_member import MemberStatus, ResourceMember
    from app.models.share_link import ResourceType

    project.metadata_json = {
        **(project.metadata_json or {}),
        "default_issue_security": "related",
    }
    test_db.add(
        ResourceMember.create(
            resource_type=ResourceType.CLOUD_PROJECT.value,
            resource_id=int(project.id),
            entity_type="authenticated_users",
            entity_id="*",
            role="Viewer",
            status=MemberStatus.APPROVED.value,
        )
    )
    visible_task = LoopItem(
        id=f"CHAT-RELATED-{uuid.uuid4().hex[:8]}",
        cloud_project_id=project.id,
        title="Visible task",
        description="",
        status="open",
        assignee_user_id=visitor.id,
        created_by_user_id=test_user.id,
    )
    hidden_task = LoopItem(
        id=f"CHAT-HIDDEN-{uuid.uuid4().hex[:8]}",
        cloud_project_id=project.id,
        title="Hidden task",
        description="",
        status="open",
        created_by_user_id=test_user.id,
    )
    test_db.add_all([visible_task, hidden_task])
    test_db.commit()

    owner_message = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=visible_task.id,
            content="Owner context",
        ),
    )

    messages = project_chat_service.subscribe(
        test_db,
        user_id=visitor.id,
        request=ProjectChatSubscribe(projectId=project.id, taskId=visible_task.id),
    )
    assert [message.message_id for message in messages] == [
        owner_message.message.message_id
    ]
    invited_reply = project_chat_service.send(
        test_db,
        user_id=visitor.id,
        user_name=visitor.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=visible_task.id,
            content="Current assignee can discuss the invited Issue",
        ),
    )
    assert (
        invited_reply.message.content
        == "Current assignee can discuss the invited Issue"
    )
    test_db.add(
        ResourceMember.create(
            resource_type=ResourceType.CLOUD_PROJECT.value,
            resource_id=int(project.id),
            entity_type="user",
            entity_id=str(visitor.id),
            role="Viewer",
            status=MemberStatus.APPROVED.value,
        )
    )
    test_db.commit()
    explicit_reply = project_chat_service.send(
        test_db,
        user_id=visitor.id,
        user_name=visitor.user_name,
        request=ProjectChatSend(
            clientMessageId=str(uuid.uuid4()),
            projectId=project.id,
            taskId=visible_task.id,
            content="Invited explicit Viewer can discuss this Issue",
        ),
    )
    assert (
        explicit_reply.message.content
        == "Invited explicit Viewer can discuss this Issue"
    )
    visible_task.assignee_user_id = None
    visible_task.metadata_json = {"security_level": "open"}
    test_db.commit()
    with pytest.raises(HTTPException) as denied:
        project_chat_service.send(
            test_db,
            user_id=visitor.id,
            user_name=visitor.user_name,
            request=ProjectChatSend(
                clientMessageId=str(uuid.uuid4()),
                projectId=project.id,
                taskId=visible_task.id,
                content="Rejected reply",
            ),
        )
    assert denied.value.status_code == 403
    with pytest.raises(HTTPException) as denied_execution:
        project_chat_service.start_agent_response(
            test_db,
            user_id=visitor.id,
            request=ProjectChatAgentStart(
                projectId=project.id,
                taskId=visible_task.id,
                agentId="12",
                runtimeDeviceId="visitor-device",
                runtimeTaskId="visitor-task",
            ),
        )
    assert denied_execution.value.status_code == 403
    with pytest.raises(HTTPException) as hidden:
        project_chat_service.subscribe(
            test_db,
            user_id=visitor.id,
            request=ProjectChatSubscribe(
                projectId=project.id,
                taskId=hidden_task.id,
            ),
        )
    assert hidden.value.status_code == 404


def test_subscribe_reconciles_stale_run_metadata_from_terminal_message(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="runtime-task-metadata-stale",
        ),
    )
    stored_message = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.message_id == response.message_id)
        .one()
    )
    stored_message.status = "completed"
    stored_message.message_type = "text"
    stored_message.content = "任务已执行完成。"
    stored_message.metadata_json = {
        **stored_message.metadata_json,
        "run_status": "running",
    }
    test_db.commit()

    messages = project_chat_service.subscribe(
        test_db,
        user_id=test_user.id,
        request=ProjectChatSubscribe(projectId=project.id),
    )

    assert messages[-1].message_id == response.message_id
    assert messages[-1].status == "completed"
    assert messages[-1].metadata["run_status"] == "completed"


def test_subscribe_does_not_reconcile_manager_assignment_as_an_execution(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    response = project_chat_service.start_agent_response(
        test_db,
        user_id=test_user.id,
        request=ProjectChatAgentStart(
            projectId=project.id,
            agentId="12",
            runtimeDeviceId="local-device",
            runtimeTaskId="manager-assignment-session",
        ),
    )
    row = (
        test_db.query(ProjectChatMessage)
        .filter_by(message_id=response.message_id)
        .one()
    )
    row.status = "completed"
    row.metadata_json = {
        **row.metadata_json,
        "activity_type": "manager_assignment",
        "run_status": "running",
    }
    test_db.commit()

    with patch.object(project_chat_service, "_commit") as commit:
        messages = project_chat_service.subscribe(
            test_db,
            user_id=test_user.id,
            request=ProjectChatSubscribe(projectId=project.id),
        )
        commit.assert_not_called()

    assert messages[-1].metadata["run_status"] == "running"
    assert row.metadata_json["run_status"] == "running"


def test_subscribe_never_rewrites_wegent_activity_sender(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    task = LoopItem(
        id="CHAT-ROBOT-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Run with Wegent",
        description="",
        status="in_progress",
        assignee_agent_id="12",
        created_by_user_id=test_user.id,
    )
    team = Kind(
        kind="Team",
        name="dev-team",
        namespace="default",
        user_id=test_user.id,
        is_active=True,
        json={"spec": {}, "metadata": {"name": "dev-team"}},
    )
    test_db.add_all([task, team])
    test_db.commit()
    execution = LoopItemExecution(
        loop_item_id=task.id,
        cloud_project_id=project.id,
        executor_owner_user_id=test_user.id,
        agent_id="12",
        team_id=team.id,
        assigner_user_id=test_user.id,
        execution_environment="wegent",
        status="queued",
    )
    test_db.add(execution)
    test_db.commit()
    message_id = str(uuid.uuid4())
    message = ProjectChatMessage(
        message_id=message_id,
        client_message_id=message_id,
        project_id=project.id,
        task_id=task.id,
        sender_type="agent",
        sender_id=f"wegent_team:{team.id}",
        sender_name="dev-team",
        message_type="agent_status",
        content="",
        metadata_json={
            "execution_id": execution.id,
            "executor_type": "wegent_team",
            "executor_ref": str(team.id),
            "run_status": "queued",
        },
        agent_id="",
        status="pending",
    )
    test_db.add(message)
    test_db.commit()

    messages = project_chat_service.subscribe(
        test_db,
        user_id=test_user.id,
        request=ProjectChatSubscribe(projectId=project.id, taskId=task.id),
    )

    assert messages[-1].sender["id"] == f"wegent_team:{team.id}"
    assert messages[-1].sender["name"] == "dev-team"
    assert messages[-1].agent_id is None
    test_db.refresh(message)
    assert message.sender_id == f"wegent_team:{team.id}"
    assert message.sender_name == "dev-team"
    assert message.agent_id == ""


def test_agent_response_dedup_matches_mysql_empty_trigger_sentinel(
    test_db: Session, test_user: User
) -> None:
    """Queue-dispatched runs have no trigger message; repeated starts for the
    same runtime task must reuse the streaming row instead of duplicating it
    (MySQL stores the unset trigger as an empty string, not NULL)."""

    project = create_project(test_db, test_user)
    request = ProjectChatAgentStart(
        projectId=project.id,
        agentId="12",
        runtimeDeviceId="device-1",
        runtimeTaskId="runtime-task-1",
        model="gpt-5.5-codex",
    )
    first = project_chat_service.start_agent_response(
        test_db, user_id=test_user.id, request=request
    )
    second = project_chat_service.start_agent_response(
        test_db, user_id=test_user.id, request=request
    )

    assert first.message_id == second.message_id
    rows = (
        test_db.query(ProjectChatMessage)
        .filter(
            ProjectChatMessage.agent_id == "12",
            ProjectChatMessage.runtime_task_id == "runtime-task-1",
            ProjectChatMessage.runtime_device_id == "device-1",
            loop_datetime_is_unset(ProjectChatMessage.deleted_at),
        )
        .all()
    )
    assert len(rows) == 1


def test_invited_resource_projection_keeps_private_configuration_out_of_issue_responses(
    test_db: Session, test_user: User
) -> None:
    project = create_project(test_db, test_user)
    item = LoopItem(
        cloud_project_id=project.id,
        sequence_number=1,
        title="Invited Agent",
        description="Work",
        status="todo",
        priority="medium",
        created_by_user_id=test_user.id,
        metadata_json={
            "resource_participants": [
                {
                    "kind": "agent",
                    "id": 12,
                    "name": "Reviewer",
                    "instructions": "Private configuration",
                    "team_id": 12,
                }
            ]
        },
    )
    test_db.add(item)
    test_db.commit()
    test_db.refresh(item)
    values = loop_item_service.response_values(test_db, item, test_user.id)
    response = LoopItemResponse.model_validate(values).model_dump()
    assert response["resource_participants"] == [
        {"kind": "agent", "id": 12, "name": "Reviewer"}
    ]

    access = require_cloud_project_role(test_db, project.id, test_user.id)
    context = LoopItemReadContext.load(test_db, [item], test_user.id, access)
    context.visible_ids.clear()
    hidden = loop_item_service.response_values(
        test_db, item, test_user.id, access, read_context=context
    )
    assert hidden["resource_participants"] == []
