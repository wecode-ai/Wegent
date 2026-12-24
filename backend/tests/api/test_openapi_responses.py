# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
API integration tests for OpenAPI v1/responses endpoints.
"""

import asyncio
import hashlib
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import BackgroundTasks, Request
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.endpoints.openapi_responses import (
    _task_to_response_object,
    cancel_response,
)
from app.models.api_key import KEY_TYPE_PERSONAL, APIKey
from app.models.kind import Kind
from app.models.resource_member import MemberStatus, ResourceMember, ResourceRole
from app.models.share_link import ResourceType
from app.models.subtask import SenderType, Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.models.user import User


def test_create_response_is_owned_by_rust(test_app) -> None:
    assert not any(
        isinstance(route, APIRoute)
        and route.path == "/api/v1/responses"
        and "POST" in route.methods
        for route in test_app.routes
    )


@pytest.fixture
def test_team(test_db: Session, test_user: User) -> Kind:
    """Create a test Team Kind."""
    team_json = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Team",
        "metadata": {"name": "test-team", "namespace": "default"},
        "spec": {
            "collaborationModel": "sequential",
            "members": [
                {
                    "botRef": {"name": "test-bot", "namespace": "default"},
                    "role": "worker",
                }
            ],
        },
    }
    team = Kind(
        user_id=test_user.id,
        kind="Team",
        name="test-team",
        namespace="default",
        json=team_json,
        is_active=True,
    )
    test_db.add(team)
    test_db.commit()
    test_db.refresh(team)
    return team


@pytest.fixture
def test_bot(test_db: Session, test_user: User) -> Kind:
    """Create a test Bot Kind."""
    bot_json = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Bot",
        "metadata": {"name": "test-bot", "namespace": "default"},
        "spec": {
            "shellRef": {"name": "chat-shell", "namespace": "default"},
            "ghostRef": {"name": "test-ghost", "namespace": "default"},
            "modelRef": {"name": "gpt-4", "namespace": "default"},
        },
    }
    bot = Kind(
        user_id=test_user.id,
        kind="Bot",
        name="test-bot",
        namespace="default",
        json=bot_json,
        is_active=True,
    )
    test_db.add(bot)
    test_db.commit()
    test_db.refresh(bot)
    return bot


@pytest.fixture
def test_public_shell(test_db: Session) -> Kind:
    """Create a public Shell Kind (user_id=0)."""
    shell_json = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Shell",
        "metadata": {"name": "chat-shell", "namespace": "default"},
        "spec": {"shellType": "Chat"},
    }
    shell = Kind(
        user_id=0,
        kind="Shell",
        name="chat-shell",
        namespace="default",
        json=shell_json,
        is_active=True,
    )
    test_db.add(shell)
    test_db.commit()
    test_db.refresh(shell)
    return shell


@pytest.fixture
def test_model(test_db: Session, test_user: User) -> Kind:
    """Create a test Model Kind."""
    model_json = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Model",
        "metadata": {"name": "gpt-4", "namespace": "default"},
        "spec": {"provider": "openai", "modelName": "gpt-4"},
    }
    model = Kind(
        user_id=test_user.id,
        kind="Model",
        name="gpt-4",
        namespace="default",
        json=model_json,
        is_active=True,
    )
    test_db.add(model)
    test_db.commit()
    test_db.refresh(model)
    return model


@pytest.fixture
def test_task(test_db: Session, test_user: User, test_team: Kind) -> TaskResource:
    """Create a test Task Kind."""
    task_json = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Task",
        "metadata": {
            "name": "task-test",
            "namespace": "default",
            "labels": {
                "type": "online",
                "taskType": "chat",
                "source": "chat_shell",
            },
        },
        "spec": {
            "title": "Test task",
            "prompt": "Hello",
            "teamRef": {"name": "test-team", "namespace": "default"},
            "workspaceRef": {"name": "workspace-1", "namespace": "default"},
        },
        "status": {
            "status": "COMPLETED",
            "progress": 100,
            "result": {"value": "Hello! How can I help you?"},
            "errorMessage": "",
            "createdAt": datetime.now().isoformat(),
            "updatedAt": datetime.now().isoformat(),
            "completedAt": datetime.now().isoformat(),
        },
    }
    # Don't set explicit id, let the database assign it
    task = TaskResource(
        user_id=test_user.id,
        kind="Task",
        name="task-test",
        namespace="default",
        json=task_json,
        is_active=True,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    return task


def _assistant_subtask_with_pending_form(
    *,
    subtask_id: int,
    task_id: int,
    user_id: int,
    team_id: int,
) -> Subtask:
    tool_use_id = f"call_mcp_{subtask_id}"
    return Subtask(
        id=subtask_id,
        user_id=user_id,
        task_id=task_id,
        team_id=team_id,
        title="Assistant response",
        bot_ids=[1],
        role=SubtaskRole.ASSISTANT,
        executor_namespace="",
        executor_name="",
        prompt="",
        status=SubtaskStatus.COMPLETED,
        progress=100,
        message_id=2,
        parent_id=1,
        error_message="",
        completed_at=datetime.now(),
        result={
            "blocks": [
                {
                    "id": tool_use_id,
                    "type": "tool",
                    "tool_use_id": tool_use_id,
                    "tool_name": "interactive_form_question",
                    "tool_input": {
                        "questions": [
                            {"id": "exp_id", "question": "Enter experiment id"}
                        ],
                    },
                    "tool_output": {
                        "pending_user_input": True,
                        "pending_user_input_payload": {
                            "type": "interactive_form_question",
                            "tool_use_id": tool_use_id,
                            "submit_mode": "new_response",
                            "submit_format": "markdown_message",
                        },
                    },
                    "tool_protocol": "mcp_call",
                    "server_label": "interactive-form",
                    "status": "done",
                }
            ]
        },
        sender_type=SenderType.TEAM,
        sender_user_id=0,
    )


@pytest.mark.api
class TestOpenAPIChatSession:
    """Test session setup used by chat execution."""

    def test_setup_chat_session_reuses_previous_executor_for_follow_up(
        self,
        test_db: Session,
        test_user: User,
        test_team: Kind,
        test_bot: Kind,
        test_model: Kind,
        test_public_shell: Kind,
        test_task: TaskResource,
    ):
        """Follow-up assistant subtask should inherit previous executor metadata."""
        from app.services.openapi.chat_session import setup_chat_session

        previous_user = Subtask(
            user_id=test_user.id,
            task_id=test_task.id,
            team_id=test_team.id,
            title="Previous user message",
            bot_ids=[test_bot.id],
            role=SubtaskRole.USER,
            executor_namespace="",
            executor_name="",
            prompt="Draw a cat",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=1,
            parent_id=0,
            error_message="",
            completed_at=datetime.now(),
            result=None,
            sender_type=SenderType.USER,
            sender_user_id=test_user.id,
        )
        previous_assistant = Subtask(
            user_id=test_user.id,
            task_id=test_task.id,
            team_id=test_team.id,
            title="Previous assistant response",
            bot_ids=[test_bot.id],
            role=SubtaskRole.ASSISTANT,
            executor_namespace="default",
            executor_name="executor-123",
            prompt="",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=2,
            parent_id=1,
            error_message="",
            completed_at=datetime.now(),
            result={"value": "Here is the image"},
            sender_type=SenderType.TEAM,
            sender_user_id=0,
        )
        test_db.add(previous_user)
        test_db.add(previous_assistant)
        test_db.commit()

        setup = setup_chat_session(
            db=test_db,
            user=test_user,
            team=test_team,
            model_info={"namespace": "default", "team_name": "test-team"},
            input_text="Make it blue",
            tool_settings={},
            task_id=test_task.id,
        )

        assert setup.assistant_subtask.executor_name == "executor-123"
        assert setup.assistant_subtask.executor_namespace == "default"

    def test_setup_chat_session_uses_generation_model_type_as_task_type(self):
        from app.services.openapi.chat_session import setup_chat_session

        session = SimpleNamespace(
            task=SimpleNamespace(id=41),
            task_id=41,
            user_subtask=SimpleNamespace(id=42),
            assistant_subtask=SimpleNamespace(id=43),
            existing_subtasks=[],
            bot_name="video-bot",
            bot_namespace="default",
        )

        with patch(
            "app.services.openapi.chat_session.prepare_execution_session",
            return_value=session,
        ) as prepare_session:
            setup_chat_session(
                db=MagicMock(),
                user=SimpleNamespace(id=7),
                team=SimpleNamespace(id=9),
                model_info={
                    "namespace": "default",
                    "team_name": "video-agent",
                    "model_type": "video",
                },
                input_text="Generate a video",
                tool_settings={},
                generation_params={
                    "resolution": "1080p",
                    "duration": 5,
                },
            )

        task_params = prepare_session.call_args.kwargs["task_params"]
        assert task_params.task_type == "video"
        assert task_params.generate_params == {
            "resolution": "1080p",
            "duration": 5,
        }


@pytest.mark.api
class TestOpenAPIResponseRendering:
    """Test rendering shared by Responses cancellation."""

    def test_task_to_response_object_omits_pending_user_input_from_subtasks(
        self,
        test_user: User,
        test_team: Kind,
    ):
        """GET /v1/responses/{id} should not expose legacy pending form state."""
        task_dict = {
            "id": 42,
            "status": "COMPLETED",
            "created_at": datetime.now(),
        }
        assistant_subtask = _assistant_subtask_with_pending_form(
            subtask_id=204,
            task_id=42,
            user_id=test_user.id,
            team_id=test_team.id,
        )

        response = _task_to_response_object(
            task_dict,
            "default#test-team",
            subtasks=[assistant_subtask],
        )

        assert response.status == "completed"
        assert response.pending_user_input is None
        assert response.pending_user_input_payload is None
        assert response.output[0].type == "mcp_call"
        assert "pending_user_input" not in response.output[0].output
        assert "pending_user_input_payload" not in response.output[0].output

    def test_task_to_response_object_ignores_stale_pending_state_from_earlier_turn(
        self,
        test_user: User,
        test_team: Kind,
    ):
        """GET reconstruction should only inspect the latest assistant turn for pending state."""
        task_dict = {
            "id": 43,
            "status": "COMPLETED",
            "created_at": datetime.now(),
        }
        stale_assistant = _assistant_subtask_with_pending_form(
            subtask_id=205,
            task_id=43,
            user_id=test_user.id,
            team_id=test_team.id,
        )
        current_assistant = Subtask(
            user_id=test_user.id,
            task_id=43,
            team_id=test_team.id,
            title="Assistant response",
            bot_ids=[1],
            role=SubtaskRole.ASSISTANT,
            executor_namespace="",
            executor_name="",
            prompt="",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=3,
            parent_id=1,
            error_message="",
            completed_at=datetime.now(),
            result={"value": "done"},
            sender_type=SenderType.TEAM,
            sender_user_id=0,
        )

        response = _task_to_response_object(
            task_dict,
            "default#test-team",
            subtasks=[stale_assistant, current_assistant],
        )

        assert response.status == "completed"
        assert response.pending_user_input is None
        assert response.pending_user_input_payload is None

    def test_task_to_response_object_echoes_project_id(self):
        """The response object echoes the task's project group id."""
        task_dict = {
            "id": 44,
            "status": "COMPLETED",
            "created_at": datetime.now(),
            "project_id": 2584,
        }

        response = _task_to_response_object(task_dict, "default#test-team")

        assert response.project_id == 2584

        # A zero/absent project id is dropped like the source's `or None`.
        assert _task_to_response_object({**task_dict, "project_id": 0}, "m").project_id is None
        assert (
            _task_to_response_object(
                {key: value for key, value in task_dict.items() if key != "project_id"},
                "m",
            ).project_id
            is None
        )


@pytest.mark.api
class TestOpenAPIResponsesCancel:
    """Test POST /api/v1/responses/{response_id}/cancel endpoint."""

    #     def test_cancel_response_invalid_format(
    #         self, test_client: TestClient, test_api_key
    #     ):
    #         """Test cancel response fails with invalid response_id format."""
    #         response = test_client.post(
    #             "/api/v1/responses/invalid_id/cancel",
    #             headers={"X-API-Key": test_api_key[0]},
    #         )

    #         assert response.status_code == 400
    #         assert "Invalid response_id format" in response.json()["detail"]

    #     def test_cancel_response_invalid_number(
    #         self, test_client: TestClient, test_api_key
    #     ):
    #         """Test cancel response fails with invalid response_id number."""
    #         response = test_client.post(
    #             "/api/v1/responses/resp_abc/cancel",
    #             headers={"X-API-Key": test_api_key[0]},
    #         )

    #         assert response.status_code == 400
    #         assert "Invalid response_id format" in response.json()["detail"]

    #     def test_cancel_response_not_found(self, test_client: TestClient, test_api_key):
    #         """Test cancel response fails when response not found."""
    #         response = test_client.post(
    #             "/api/v1/responses/resp_99999/cancel",
    #             headers={"X-API-Key": test_api_key[0]},
    #         )

    #         assert response.status_code == 404
    #         assert "not found" in response.json()["detail"]

    #     def test_cancel_response_without_auth(self, test_client: TestClient):
    #         """Test cancel response fails without authentication."""
    #         response = test_client.post("/api/v1/responses/resp_1/cancel")

    #         assert response.status_code == 401

    #     @patch("app.services.chat.storage.session_manager")
    #     def test_cancel_response_chat_shell_success(
    #         self,
    #         mock_session_manager,
    #         test_client: TestClient,
    #         test_api_key,
    #         test_db: Session,
    #         test_user: User,
    #         test_team: Kind,
    #     ):
    #         """Test successful cancel for Chat Shell task."""
    #         # Create a running task
    #         task_json = {
    #             "apiVersion": "agent.wecode.io/v1",
    #             "kind": "Task",
    #             "metadata": {
    #                 "name": "task-running",
    #                 "namespace": "default",
    #                 "labels": {"source": "chat_shell"},
    #             },
    #             "spec": {
    #                 "title": "Running task",
    #                 "prompt": "Hello",
    #                 "teamRef": {"name": "test-team", "namespace": "default"},
    #                 "workspaceRef": {"name": "workspace-1", "namespace": "default"},
    #             },
    #             "status": {
    #                 "status": "RUNNING",
    #                 "progress": 50,
    #                 "result": None,
    #                 "errorMessage": "",
    #                 "createdAt": datetime.now().isoformat(),
    #                 "updatedAt": datetime.now().isoformat(),
    #             },
    #         }
    #         task = TaskResource(
    #             user_id=test_user.id,
    #             kind="Task",
    #             name="task-running",
    #             namespace="default",
    #             json=task_json,
    #             is_active=True,
    #         )
    #         test_db.add(task)
    #         test_db.commit()
    #         test_db.refresh(task)

    #         # Create running subtask
    #         running_subtask = Subtask(
    #             user_id=test_user.id,
    #             task_id=task.id,
    #             team_id=test_team.id,
    #             title="Assistant response",
    #             bot_ids=[1],
    #             role=SubtaskRole.ASSISTANT,
    #             executor_namespace="",
    #             executor_name="",
    #             prompt="",
    #             status=SubtaskStatus.RUNNING,
    #             progress=50,
    #             message_id=1,
    #             parent_id=0,
    #             error_message="",
    #             completed_at=datetime(1970, 1, 1, 0, 0, 0),
    #             result=None,
    #             sender_type=SenderType.TEAM,
    #             sender_user_id=0,
    #         )
    #         test_db.add(running_subtask)
    #         test_db.commit()
    #         test_db.refresh(running_subtask)

    #         # Mock session_manager methods
    #         mock_session_manager.get_streaming_content = AsyncMock(
    #             return_value="Partial content"
    #         )
    #         mock_session_manager.response_cancel.prepare.return_value = "intent"
    #         mock_session_manager.finish_response_cancel = AsyncMock(return_value=True)

    #         response = test_client.post(
    #             f"/api/v1/responses/resp_{task.id}/cancel",
    #             headers={"X-API-Key": test_api_key[0]},
    #         )

    #         assert response.status_code == 200
    #         data = response.json()
    #         assert data["id"] == f"resp_{task.id}"
    #         mock_session_manager.response_cancel.prepare.assert_called_once_with(
    #             running_subtask.id
    #         )
    #         mock_session_manager.finish_response_cancel.assert_awaited_once_with(
    #             running_subtask.id, "intent"
    #         )

    @patch(
        "app.services.adapters.task_kinds.operations.TaskOperationsMixin.cancel_task"
    )
    @patch("app.services.chat.storage.session_manager")
    def test_cancel_response_routes_device_bound_chat_shell_to_cancel_service(
        self,
        mock_session_manager,
        mock_cancel_task,
        test_api_key,
        test_db: Session,
        test_user: User,
        test_team: Kind,
    ):
        """A device-bound Responses turn must not take the Chat SSE branch."""
        task_json = {
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Task",
            "metadata": {
                "name": "task-device-running",
                "namespace": "default",
                "labels": {"source": "chat_shell"},
            },
            "spec": {
                "title": "Running device task",
                "prompt": "Hello",
                "teamRef": {"name": "test-team", "namespace": "default"},
                "workspaceRef": {"name": "workspace-1", "namespace": "default"},
                "device_id": "device-old-route",
            },
            "status": {
                "status": "RUNNING",
                "progress": 50,
                "result": None,
                "errorMessage": "",
                "createdAt": datetime.now().isoformat(),
                "updatedAt": datetime.now().isoformat(),
            },
        }
        task = TaskResource(
            user_id=test_user.id,
            kind="Task",
            name="task-device-running",
            namespace="default",
            json=task_json,
            is_active=True,
        )
        test_db.add(task)
        test_db.commit()
        test_db.refresh(task)
        running_subtask = Subtask(
            user_id=test_user.id,
            task_id=task.id,
            team_id=test_team.id,
            title="Assistant response",
            bot_ids=[1],
            role=SubtaskRole.ASSISTANT,
            executor_namespace="user-7",
            executor_name="device-device-old-route",
            prompt="",
            status=SubtaskStatus.RUNNING,
            progress=50,
            message_id=1,
            parent_id=0,
            error_message="",
            completed_at=datetime(1970, 1, 1, 0, 0, 0),
            result=None,
            sender_type=SenderType.TEAM,
            sender_user_id=0,
        )
        test_db.add(running_subtask)
        test_db.commit()
        mock_cancel_task.return_value = {
            "message": "Cancel request accepted",
            "status": "CANCELLING",
        }
        mock_session_manager.get_streaming_content = AsyncMock(return_value="partial")
        mock_session_manager.finish_response_cancel = AsyncMock()

        request = Request(
            {
                "type": "http",
                "method": "POST",
                "path": f"/api/v1/responses/resp_{task.id}/cancel",
                "headers": [],
                "client": ("127.0.0.1", 12345),
                "scheme": "http",
                "server": ("testserver", 80),
                "root_path": "",
                "query_string": b"",
            }
        )
        request.state.user = test_user
        request.state.api_key_name = "test"

        async def invoke():
            return await cancel_response(
                request,  # type: ignore[arg-type]
                f"resp_{task.id}",
                BackgroundTasks(),
                db=test_db,
                current_user=test_user,
            )

        result = asyncio.run(invoke())

        mock_cancel_task.assert_awaited_once()
        mock_session_manager.response_cancel.prepare.assert_not_called()
        mock_session_manager.finish_response_cancel.assert_not_awaited()
        assert result.status in {"cancelled", "in_progress"}


#     @patch("app.services.chat.storage.session_manager")
#     def test_cancel_response_chat_shell_group_member_success(
#         self,
#         mock_session_manager,
#         test_client: TestClient,
#         test_db: Session,
#         test_user: User,
#         test_team: Kind,
#     ):
#         """Group chat members can cancel their own running response."""
#         member = User(
#             user_name="groupmember",
#             password_hash="hashed",
#             email="groupmember@example.com",
#             is_active=True,
#             git_info=None,
#         )
#         test_db.add(member)
#         test_db.flush()

#         raw_key = "wg-group-member-key"
#         member_key = APIKey(
#             user_id=member.id,
#             key_hash=hashlib.sha256(raw_key.encode()).hexdigest(),
#             key_prefix="wg-group...",
#             name="Group Member API Key",
#             key_type=KEY_TYPE_PERSONAL,
#             description="Group member key",
#             expires_at=datetime.utcnow() + timedelta(days=365),
#             is_active=True,
#         )
#         test_db.add(member_key)

#         task_json = {
#             "apiVersion": "agent.wecode.io/v1",
#             "kind": "Task",
#             "metadata": {
#                 "name": "task-group-running",
#                 "namespace": "default",
#                 "labels": {"source": "chat_shell"},
#             },
#             "spec": {
#                 "title": "Running group task",
#                 "prompt": "Hello",
#                 "teamRef": {"name": "test-team", "namespace": "default"},
#                 "workspaceRef": {"name": "workspace-1", "namespace": "default"},
#             },
#             "status": {
#                 "status": "RUNNING",
#                 "progress": 50,
#                 "result": None,
#                 "errorMessage": "",
#                 "createdAt": datetime.now().isoformat(),
#                 "updatedAt": datetime.now().isoformat(),
#             },
#         }
#         task = TaskResource(
#             user_id=test_user.id,
#             kind="Task",
#             name="task-group-running",
#             namespace="default",
#             json=task_json,
#             is_active=True,
#             is_group_chat=True,
#         )
#         test_db.add(task)
#         test_db.flush()

#         member_record = ResourceMember(
#             resource_type=ResourceType.TASK,
#             resource_id=task.id,
#             entity_type="user",
#             entity_id=str(member.id),
#             user_id=member.id,
#             role=ResourceRole.Reporter.value,
#             status=MemberStatus.APPROVED,
#             copied_resource_id=0,
#         )
#         running_subtask = Subtask(
#             user_id=member.id,
#             task_id=task.id,
#             team_id=test_team.id,
#             title="Assistant response",
#             bot_ids=[1],
#             role=SubtaskRole.ASSISTANT,
#             executor_namespace="",
#             executor_name="",
#             prompt="",
#             status=SubtaskStatus.RUNNING,
#             progress=50,
#             message_id=1,
#             parent_id=0,
#             error_message="",
#             completed_at=datetime(1970, 1, 1, 0, 0, 0),
#             result=None,
#             sender_type=SenderType.TEAM,
#             sender_user_id=member.id,
#         )
#         test_db.add_all([member_record, running_subtask])
#         test_db.commit()
#         test_db.refresh(task)

#         mock_session_manager.get_streaming_content = AsyncMock(
#             return_value="Partial content"
#         )
#         mock_session_manager.response_cancel.prepare.return_value = "intent"
#         mock_session_manager.finish_response_cancel = AsyncMock(return_value=True)

#         response = test_client.post(
#             f"/api/v1/responses/resp_{task.id}/cancel",
#             headers={"X-API-Key": raw_key},
#         )

#         assert response.status_code == 200
#         assert response.json()["id"] == f"resp_{task.id}"


@pytest.mark.api
class TestOpenAPIResponsesHelpers:
    """Test helper functions used in openapi_responses."""

    def test_parse_model_string_two_parts(self):
        """Test parsing model string with namespace and team name."""
        from app.services.openapi.helpers import parse_model_string

        result = parse_model_string("default#my-team")
        assert result["namespace"] == "default"
        assert result["team_name"] == "my-team"
        assert result["model_id"] is None

    def test_parse_model_string_three_parts(self):
        """Test parsing model string with namespace, team name, and model id."""
        from app.services.openapi.helpers import parse_model_string

        result = parse_model_string("default#my-team#gpt-4")
        assert result["namespace"] == "default"
        assert result["team_name"] == "my-team"
        assert result["model_id"] == "gpt-4"

    def test_parse_model_string_invalid(self):
        """Test parsing invalid model string raises exception."""
        from app.services.openapi.helpers import parse_model_string

        with pytest.raises(Exception):
            parse_model_string("invalid-format")

    def test_extract_input_text_string(self):
        """Test extracting input text from string."""
        from app.services.openapi.helpers import extract_input_text

        result = extract_input_text("Hello, world!")
        assert result == "Hello, world!"

    def test_extract_input_text_list(self):
        """Test extracting input text from list."""
        from app.schemas.openapi_response import InputItem
        from app.services.openapi.helpers import extract_input_text

        input_list = [
            InputItem(role="user", content="First message"),
            InputItem(role="assistant", content="Response"),
            InputItem(role="user", content="Second message"),
        ]
        result = extract_input_text(input_list)
        assert result == "Second message"

    def test_parse_wegent_tools_empty(self):
        """Test parsing empty tools list."""
        from app.services.openapi.helpers import parse_wegent_tools

        result = parse_wegent_tools(None)
        assert result["enable_chat_bot"] is False

    def test_parse_wegent_tools_chat_bot(self):
        """Test parsing tools with chat bot enabled."""
        from app.schemas.openapi_response import WegentTool
        from app.services.openapi.helpers import parse_wegent_tools

        tools = [WegentTool(type="wegent_chat_bot")]
        result = parse_wegent_tools(tools)
        assert result["enable_chat_bot"] is True

    def test_wegent_status_to_openai_status(self):
        """Test status conversion from Wegent to OpenAI format."""
        from app.services.openapi.helpers import wegent_status_to_openai_status

        assert wegent_status_to_openai_status("PENDING") == "queued"
        assert wegent_status_to_openai_status("RUNNING") == "in_progress"
        assert wegent_status_to_openai_status("COMPLETED") == "completed"
        assert wegent_status_to_openai_status("FAILED") == "failed"
        assert wegent_status_to_openai_status("CANCELLED") == "cancelled"
        assert wegent_status_to_openai_status("UNKNOWN") == "incomplete"

    def test_subtask_status_to_message_status(self):
        """Test subtask status to message status conversion."""
        from app.services.openapi.helpers import subtask_status_to_message_status

        assert subtask_status_to_message_status("PENDING") == "in_progress"
        assert subtask_status_to_message_status("RUNNING") == "in_progress"
        assert subtask_status_to_message_status("COMPLETED") == "completed"
        assert subtask_status_to_message_status("FAILED") == "incomplete"
