# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for chat task manager subtask creation."""

from contextlib import contextmanager
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy.orm import Session

from app.core.constants import CLIENT_ORIGIN_FRONTEND
from app.models.kind import Kind
from app.models.project import Project
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.models.user import User
from app.services.chat.storage.task_manager import (
    TaskCreationParams,
    _schedule_memory_save,
    create_assistant_subtask,
    create_new_task,
    create_task_and_subtasks,
)


@contextmanager
def _mock_db_session(db):
    yield db


def test_schedule_memory_save_uses_loop_independent_scheduler() -> None:
    memory_manager = SimpleNamespace(save_user_message_async=AsyncMock())
    messages = [{"role": "user", "content": "remember this"}]

    with patch(
        "app.services.chat.storage.task_manager.schedule_async_task"
    ) as schedule_mock:
        _schedule_memory_save(
            memory_manager,
            user_id=7,
            team_id=11,
            task_id=13,
            subtask_id=17,
            messages=messages,
            workspace_id="default/workspace",
            project_id=19,
            is_group_chat=False,
        )

    schedule_mock.assert_called_once_with(
        memory_manager.save_user_message_async,
        user_id="7",
        team_id="11",
        task_id="13",
        subtask_id="17",
        messages=messages,
        workspace_id="default/workspace",
        project_id="19",
        is_group_chat=False,
    )
    memory_manager.save_user_message_async.assert_not_awaited()


def test_database_handler_updates_subtask_status_through_store():
    """Runtime executor callbacks should mutate subtasks through SubtaskStore."""
    from app.services.chat.storage.db import DatabaseHandler

    db = MagicMock()
    subtask = SimpleNamespace(
        id=1861,
        task_id=1385,
        status=SubtaskStatus.PENDING,
        result=None,
        executor_name="",
    )
    handler = DatabaseHandler()
    task = _build_existing_task(task_id=1385, user_id=7)
    task.is_active = TaskResource.STATE_ACTIVE

    with (
        patch(
            "app.services.chat.storage.db._db_session",
            return_value=_mock_db_session(db),
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.get_basic_by_id",
            return_value=subtask,
        ) as get_subtask_mock,
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.update_fields"
        ) as update_mock,
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.get_basic_by_id_for_update",
            return_value=subtask,
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.get_by_id_for_update",
            return_value=task,
        ),
        patch.object(handler, "_update_task_status_in_session") as update_task_mock,
    ):
        handler._update_subtask_sync(
            subtask_id=1861,
            status="COMPLETED",
            result={"value": "done"},
        )

    get_subtask_mock.assert_called_once_with(db, subtask_id=1861)
    update_task_mock.assert_called_once_with(db, task, 1861, terminal=True)
    update_kwargs = update_mock.call_args.kwargs
    assert update_kwargs["subtask"] is subtask
    assert update_kwargs["status"] == SubtaskStatus.COMPLETED
    assert update_kwargs["result"] == {"value": "done"}
    assert update_kwargs["completed_at"] is not None
    db.query.assert_not_called()


def test_database_handler_recomputes_task_status_from_subtask_store():
    """Runtime task status recomputation should read assistant subtasks through store."""
    from app.services.chat.storage.db import DatabaseHandler

    db = MagicMock()
    task = _build_existing_task(task_id=1385, user_id=7)
    last_subtask = SimpleNamespace(
        id=1861,
        task_id=1385,
        status=SubtaskStatus.COMPLETED,
        result={"value": "done"},
        error_message="",
    )
    strategy = MagicMock()
    strategy.get_task_status_on_subtask_complete.return_value = ("COMPLETED", 100)
    strategy.get_auto_advance_info.return_value = None

    with (
        patch(
            "app.services.chat.storage.db._db_session",
            return_value=_mock_db_session(db),
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.get_task_by_states",
            return_value=task,
        ) as get_task_mock,
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.list_assistant_by_task",
            return_value=[last_subtask],
        ) as list_subtasks_mock,
        patch(
            "app.services.adapters.collaboration_strategy."
            "CollaborationStrategyFactory.get_strategy_for_task",
            return_value=strategy,
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.update_json"
        ) as update_task_mock,
    ):
        DatabaseHandler()._update_task_status_sync(task_id=1385)

    get_task_mock.assert_called_once_with(
        db,
        task_id=1385,
        states=TaskResource.is_active_query(),
    )
    list_subtasks_mock.assert_called_once_with(
        db, task_id=1385, owner_user_id=7, include_contexts=False
    )
    update_payload = update_task_mock.call_args.kwargs["payload"]
    assert update_payload["status"]["status"] == "COMPLETED"
    assert update_payload["status"]["progress"] == 100
    assert update_payload["status"]["result"] == {"value": "done"}
    db.query.assert_not_called()


def test_database_handler_auto_advance_uses_changed_subtask_status():
    """Pipeline auto-advance should be based on the subtask that just changed."""
    from app.services.chat.storage.db import DatabaseHandler

    db = MagicMock()
    task = _build_existing_task(task_id=1385, user_id=7)
    last_subtask = SimpleNamespace(
        id=1861,
        task_id=1385,
        status=SubtaskStatus.COMPLETED,
        result={"value": "done"},
        error_message="",
    )
    changed_subtask = SimpleNamespace(
        id=2002,
        task_id=1385,
        status=SubtaskStatus.RUNNING,
        result=None,
        error_message="",
    )
    strategy = MagicMock()
    strategy.get_task_status_on_subtask_complete.return_value = ("COMPLETED", 100)
    strategy.get_auto_advance_info.return_value = None

    with (
        patch(
            "app.services.chat.storage.db._db_session",
            return_value=_mock_db_session(db),
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.get_task_by_states",
            return_value=task,
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.list_assistant_by_task",
            return_value=[last_subtask],
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.get_by_id",
            return_value=changed_subtask,
        ),
        patch(
            "app.services.adapters.collaboration_strategy."
            "CollaborationStrategyFactory.get_strategy_for_task",
            return_value=strategy,
        ),
        patch("app.services.chat.storage.db.task_stores.task_store.update_json"),
    ):
        DatabaseHandler()._update_task_status_sync(
            task_id=1385, changed_subtask_id=2002
        )

    strategy.get_auto_advance_info.assert_called_once_with(
        db, 1385, 2002, SubtaskStatus.RUNNING.value
    )


@pytest.mark.parametrize("status", [SubtaskStatus.RUNNING, SubtaskStatus.COMPLETED])
def test_subscription_status_reads_only_latest_assistant(status):
    from app.services.chat.storage.db import DatabaseHandler

    db = MagicMock()
    task = _build_existing_task(task_id=1385, user_id=7)
    task.is_active = TaskResource.STATE_SUBSCRIPTION
    latest = SimpleNamespace(
        id=2002, status=status, result={"value": "latest"}, error_message=""
    )
    changed = SimpleNamespace(id=2001, status=SubtaskStatus.COMPLETED)
    strategy = MagicMock()
    strategy.get_task_status_on_subtask_complete.return_value = (status.value, 100)
    strategy.get_auto_advance_info.return_value = None
    with (
        patch(
            "app.services.chat.storage.db._db_session",
            return_value=_mock_db_session(db),
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.get_task_by_states",
            return_value=task,
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.list_by_task_ordered",
            return_value=[latest],
        ) as bounded,
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.list_assistant_by_task",
            side_effect=AssertionError("Subscription must not load all assistants"),
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.get_by_id",
            return_value=changed,
        ) as get_changed,
        patch(
            "app.services.adapters.collaboration_strategy."
            "CollaborationStrategyFactory.get_strategy_for_task",
            return_value=strategy,
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.update_json"
        ) as update,
    ):
        DatabaseHandler()._update_task_status_sync(1385, changed_subtask_id=2001)

    bounded.assert_called_once_with(
        db, task_id=1385, owner_user_id=7, roles=[SubtaskRole.ASSISTANT], recent_limit=1
    )
    get_changed.assert_called_once_with(db, subtask_id=2001)
    payload = update.call_args.kwargs["payload"]
    assert payload["status"]["status"] == status.value
    assert payload["status"]["result"] == {"value": "latest"}
    strategy.get_auto_advance_info.assert_called_once_with(
        db, 1385, 2001, SubtaskStatus.COMPLETED.value
    )


def test_pipeline_auto_advance_does_not_create_next_stage_subtask_in_db() -> None:
    """DB status updates should route pipeline continuation through an intent."""
    from app.services.chat.storage.db import DatabaseHandler

    db = MagicMock()
    task = SimpleNamespace(id=1385, user_id=7, json={})
    completed_subtask = SimpleNamespace(
        id=2001,
        status=SubtaskStatus.COMPLETED,
        result={"value": "done"},
    )
    task_status = SimpleNamespace(status="PENDING", progress=0, updatedAt=None)
    task_crd = MagicMock()
    task_crd.status = task_status
    task_crd.model_dump.return_value = {"status": {"status": "PENDING"}}
    advance_info = {
        "next_stage_index": 1,
        "next_bot_id": 42,
        "next_bot_name": "reviewer",
    }
    strategy = MagicMock()
    strategy.get_task_status_on_subtask_complete.return_value = ("COMPLETED", 100)
    strategy.get_auto_advance_info.return_value = advance_info

    with (
        patch(
            "app.services.chat.storage.db._db_session",
            return_value=_mock_db_session(db),
        ),
        patch(
            "app.services.chat.storage.db.task_stores.task_store.get_task_by_states",
            return_value=task,
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.list_assistant_by_task",
            return_value=[completed_subtask],
        ),
        patch(
            "app.services.chat.storage.db.task_stores.subtask_store.create_subtask",
        ) as create_mock,
        patch(
            "app.services.chat.storage.db.task_stores.task_store.update_json",
        ),
        patch("app.schemas.kind.Task.model_validate", return_value=task_crd),
        patch(
            "app.services.adapters.collaboration_strategy."
            "CollaborationStrategyFactory.get_strategy_for_task",
            return_value=strategy,
        ),
    ):
        handler = DatabaseHandler()
        result = handler._update_task_status_sync(task_id=1385, changed_subtask_id=2001)

    assert not hasattr(handler, "_auto_advance_pipeline")
    create_mock.assert_not_called()
    assert result.auto_advance is not None
    assert result.auto_advance.task_id == 1385
    assert result.auto_advance.completed_subtask_id == 2001
    assert result.auto_advance.advance_info == advance_info


def test_create_assistant_subtask_inherits_deleted_executor_state_for_recovery(
    test_db: Session,
    test_user: User,
):
    """When previous executor was deleted, new subtask should carry recovery metadata."""
    previous_subtask = Subtask(
        user_id=test_user.id,
        task_id=1385,
        team_id=1256,
        title="Previous assistant response",
        bot_ids=[1255],
        role=SubtaskRole.ASSISTANT,
        executor_namespace="default",
        executor_name="wegent-task-user7-pod7",
        executor_deleted_at=True,
        prompt="",
        status=SubtaskStatus.COMPLETED,
        progress=100,
        message_id=12,
        parent_id=11,
        error_message="",
        result={"value": "done"},
        completed_at=datetime.now(),
    )
    test_db.add(previous_subtask)
    test_db.commit()

    assistant_subtask = create_assistant_subtask(
        db=test_db,
        subtask_user_id=test_user.id,
        task_id=1385,
        team_id=1256,
        bot_ids=[1255],
        next_message_id=14,
        parent_id=13,
    )
    test_db.flush()

    # Preserve the deleted executor metadata on the current subtask so
    # dispatcher recovery can restore the workspace without scanning history.
    assert assistant_subtask.executor_name == previous_subtask.executor_name
    assert assistant_subtask.executor_namespace == previous_subtask.executor_namespace
    assert assistant_subtask.executor_deleted_at is True


def test_create_new_task_uses_auto_delete_executor_label(
    test_db: Session,
    test_user: User,
):
    """New task labels should honor auto_delete_executor from API headers."""
    team = SimpleNamespace(
        json={"spec": {"collaborationModel": "solo"}},
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="run tests",
        auto_delete_executor="true",
    )

    with patch(
        "app.services.chat.storage.task_manager.build_initial_task_knowledge_base_refs",
        return_value=[],
    ):
        task = create_new_task(test_db, test_user, team, params)

    assert task.json["metadata"]["labels"]["autoDeleteExecutor"] == "true"


def test_create_new_task_labels_omit_mcp_binary_output(
    test_db: Session,
    test_user: User,
):
    """Responses API binary-output choice should be persisted on the task."""
    team = SimpleNamespace(
        json={"spec": {"collaborationModel": "solo"}},
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )

    with patch(
        "app.services.chat.storage.task_manager.build_initial_task_knowledge_base_refs",
        return_value=[],
    ):
        default_task = create_new_task(
            test_db, test_user, team, TaskCreationParams(message="run tests")
        )
        flagged_task = create_new_task(
            test_db,
            test_user,
            team,
            TaskCreationParams(message="run tests", omit_mcp_binary_output=True),
        )

    assert "omitMcpBinaryOutput" not in default_task.json["metadata"]["labels"]
    assert flagged_task.json["metadata"]["labels"]["omitMcpBinaryOutput"] == "true"


def test_create_new_task_writes_execution_workspace(
    test_db: Session,
    test_user: User,
):
    """New worktree tasks should persist their execution workspace in Task spec."""
    team = SimpleNamespace(
        json={"spec": {"collaborationModel": "solo"}},
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="run tests",
        execution_workspace={
            "source": "git_worktree",
        },
    )

    with patch(
        "app.services.chat.storage.task_manager.build_initial_task_knowledge_base_refs",
        return_value=[],
    ):
        task = create_new_task(test_db, test_user, team, params)

    assert task.json["spec"]["execution"] == {
        "workspace": {
            "source": "git_worktree",
        }
    }


@pytest.mark.asyncio
async def test_create_task_and_subtasks_persists_resolved_device_for_existing_task(
    test_db: Session,
    test_user: User,
):
    """Existing device task follow-ups should persist the resolved device id."""
    task = _build_existing_task(task_id=2501, user_id=test_user.id)
    task.project_id = 49
    task.client_origin = CLIENT_ORIGIN_FRONTEND
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    team = SimpleNamespace(
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="pwd",
        task_type="task",
        device_id="project-device",
        client_origin=CLIENT_ORIGIN_FRONTEND,
        pipeline_bot_ids=[1255],
    )

    with (
        patch(
            "app.services.chat.storage.task_manager.initialize_redis_chat_history",
            new=AsyncMock(),
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            task_id=task.id,
            should_trigger_ai=True,
        )

    assert result.task.json["spec"]["device_id"] == "project-device"


@pytest.mark.asyncio
async def test_create_task_and_subtasks_can_defer_commit_for_atomic_binding(
    test_db: Session,
    test_user: User,
):
    task = _build_existing_task(task_id=2502, user_id=test_user.id)
    task.client_origin = CLIENT_ORIGIN_FRONTEND
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    team = SimpleNamespace(
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="run atomically",
        task_type="task",
        client_origin=CLIENT_ORIGIN_FRONTEND,
        pipeline_bot_ids=[1255],
    )

    with (
        patch.object(test_db, "commit", wraps=test_db.commit) as commit,
        patch.object(test_db, "flush", wraps=test_db.flush) as flush,
        patch(
            "app.services.chat.storage.task_manager.initialize_redis_chat_history",
            new=AsyncMock(),
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            task_id=task.id,
            should_trigger_ai=True,
            commit=False,
        )

    assert result.assistant_subtask is not None
    commit.assert_not_called()
    flush.assert_called()


def test_create_new_task_uses_real_task_row_without_placeholder(
    test_db: Session,
    test_user: User,
):
    """New chat tasks should not reserve a Placeholder row for their ID."""
    team = SimpleNamespace(
        json={"spec": {"collaborationModel": "solo"}},
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="run tests",
        execution_workspace={
            "source": "git_worktree",
        },
    )

    with patch(
        "app.services.chat.storage.task_manager.build_initial_task_knowledge_base_refs",
        return_value=[],
    ):
        task = create_new_task(test_db, test_user, team, params)

    placeholders = (
        test_db.query(TaskResource)
        .filter(
            TaskResource.user_id == test_user.id,
            TaskResource.kind == "Placeholder",
        )
        .all()
    )
    assert task.id is not None
    assert task.kind == "Task"
    assert task.name == f"task-{task.id}"
    assert task.json["spec"]["workspaceRef"]["name"] == f"workspace-{task.id}"
    assert placeholders == []


@pytest.mark.asyncio
async def test_create_task_and_subtasks_prepares_git_worktree_with_real_task_id(
    test_db: Session,
    test_user: User,
):
    """Git worktree preparation should use the created Task ID."""
    project = Project(
        user_id=test_user.id,
        name="Wegent",
        client_origin="wework",
        config={
            "mode": "workspace",
            "execution": {"targetType": "local", "deviceId": "device-1"},
            "workspace": {"source": "git", "checkoutPath": "d837/Wegent"},
            "git": {"url": "https://github.com/wecode-ai/Wegent.git"},
        },
        is_active=True,
    )
    test_db.add(project)
    test_db.commit()
    test_db.refresh(project)
    bot = Kind(
        user_id=test_user.id,
        kind="Bot",
        name="worktree-bot",
        namespace="default",
        json={},
    )
    test_db.add(bot)
    test_db.flush()
    team = SimpleNamespace(
        json={
            "metadata": {"name": "quickstart"},
            "spec": {
                "collaborationModel": "solo",
                "members": [{"botRef": {"name": bot.name}}],
            },
        },
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="run tests",
        project_id=project.id,
        client_origin="wework",
        execution_workspace={"source": "git_worktree", "branch": "develop"},
    )
    prepare_worktree_mock = AsyncMock(
        return_value={"source": "git_worktree", "path": "/workspace/worktrees/1/Wegent"}
    )

    with (
        patch(
            "app.services.chat.storage.task_manager.get_bot_ids_from_team",
            return_value=[bot.id],
        ),
        patch(
            "app.services.chat.storage.task_manager.build_initial_task_knowledge_base_refs",
            return_value=[],
        ),
        patch(
            "app.services.project_service.prepare_git_worktree_for_task",
            prepare_worktree_mock,
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            should_trigger_ai=True,
        )

    prepare_worktree_mock.assert_awaited_once()
    assert prepare_worktree_mock.await_args.kwargs["task_id"] == result.task.id
    assert prepare_worktree_mock.await_args.kwargs["base_branch"] == "develop"
    assert result.task.json["spec"]["execution"] == {
        "workspace": {
            "source": "git_worktree",
            "path": "/workspace/worktrees/1/Wegent",
        }
    }
    assert result.user_subtask.task_id == result.task.id
    assert result.assistant_subtask is not None


def test_create_assistant_subtask_inherits_active_executor_state(
    test_db: Session,
    test_user: User,
):
    """When previous executor is active (not deleted), new subtask should inherit it."""
    previous_subtask = Subtask(
        user_id=test_user.id,
        task_id=2468,
        team_id=1256,
        title="Previous assistant response",
        bot_ids=[1255],
        role=SubtaskRole.ASSISTANT,
        executor_namespace="test-namespace",
        executor_name="wegent-task-user7-pod7",
        executor_deleted_at=False,
        prompt="",
        status=SubtaskStatus.COMPLETED,
        progress=100,
        message_id=2,
        parent_id=1,
        error_message="",
        result={"value": "done"},
        completed_at=datetime.now(),
    )
    test_db.add(previous_subtask)
    test_db.commit()

    assistant_subtask = create_assistant_subtask(
        db=test_db,
        subtask_user_id=test_user.id,
        task_id=2468,
        team_id=1256,
        bot_ids=[1255],
        next_message_id=4,
        parent_id=3,
    )
    test_db.flush()

    # When previous executor is active, new subtask should inherit it
    assert assistant_subtask.executor_name == previous_subtask.executor_name
    assert assistant_subtask.executor_namespace == previous_subtask.executor_namespace
    assert assistant_subtask.executor_deleted_at is False


def test_create_assistant_subtask_defaults_to_empty_when_no_previous(
    test_db: Session,
    test_user: User,
):
    """When no previous subtask exists, new subtask should have empty executor fields."""
    assistant_subtask = create_assistant_subtask(
        db=test_db,
        subtask_user_id=test_user.id,
        task_id=2468,
        team_id=1256,
        bot_ids=[1255],
        next_message_id=2,
        parent_id=1,
    )
    test_db.flush()

    assert assistant_subtask.executor_name == ""
    assert assistant_subtask.executor_namespace == ""
    assert assistant_subtask.executor_deleted_at is False


def _build_existing_task(task_id: int, user_id: int) -> TaskResource:
    return TaskResource(
        id=task_id,
        user_id=user_id,
        kind="Task",
        name=f"task-{task_id}",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Task",
            "metadata": {"name": f"task-{task_id}", "namespace": "default"},
            "spec": {
                "title": "Existing task",
                "prompt": "Previous prompt",
                "teamRef": {
                    "name": "quickstart",
                    "namespace": "default",
                    "user_id": user_id,
                },
                "workspaceRef": {
                    "name": f"workspace-{task_id}",
                    "namespace": "default",
                },
                "is_group_chat": False,
            },
            "status": {
                "state": "Available",
                "status": "COMPLETED",
                "progress": 100,
                "result": {"value": "done"},
                "errorMessage": "stale failure",
                "createdAt": datetime.now().isoformat(),
                "updatedAt": datetime.now().isoformat(),
                "completedAt": datetime.now().isoformat(),
            },
        },
        is_active=True,
        is_group_chat=False,
    )


def _build_existing_running_task(task_id: int, user_id: int) -> TaskResource:
    task = _build_existing_task(task_id=task_id, user_id=user_id)
    task.json["status"]["status"] = "RUNNING"
    task.json["status"]["progress"] = 50
    task.json["status"]["completedAt"] = None
    return task


def test_prepare_execution_session_uses_fork_history_next_message_id(monkeypatch):
    from app.services.chat.trigger import lifecycle

    calls = {}
    db = MagicMock()
    db.get.return_value = None
    user = SimpleNamespace(id=7)
    team = SimpleNamespace(
        id=1256,
        user_id=7,
        name="quickstart",
        namespace="default",
    )
    task = _build_existing_task(task_id=1385, user_id=7)
    task.client_origin = "frontend"

    monkeypatch.setattr(lifecycle, "_load_team_crd", lambda team: None)
    monkeypatch.setattr(lifecycle, "get_bot_ids_from_team", lambda db, team: [1255])
    monkeypatch.setattr(
        lifecycle,
        "get_task_with_access_check",
        lambda db, task_id, user_id: (task, user_id),
    )
    monkeypatch.setattr(lifecycle, "check_task_status", lambda db, task: None)
    monkeypatch.setattr(
        lifecycle.task_stores.task_store,
        "update_json",
        lambda db, *, task, payload: setattr(task, "json", payload) or task,
    )
    monkeypatch.setattr(
        lifecycle,
        "task_fork_history_resolver",
        SimpleNamespace(
            resolve_for_task=lambda db, *, task_id, user_id, current_task=None, limit=None: [],
            get_next_message_id=lambda db, *, task_id, user_id, current_task=None: 9,
        ),
        raising=False,
    )

    def create_pair(**kwargs):
        calls.update(kwargs)
        return (
            SimpleNamespace(id=1, message_id=kwargs["user_message_id"]),
            SimpleNamespace(id=2, message_id=kwargs["assistant_message_id"]),
        )

    monkeypatch.setattr(
        lifecycle.task_stores.subtask_store,
        "create_user_and_assistant_subtasks",
        lambda db, **kwargs: create_pair(**kwargs),
    )

    lifecycle.prepare_execution_session(
        db=db,
        user=user,
        team=team,
        input_text="continue",
        task_params=TaskCreationParams(message="continue"),
        task_id=task.id,
        should_trigger_ai=True,
    )

    assert calls["user_message_id"] == 9
    assert calls["user_parent_id"] == 8
    assert calls["assistant_message_id"] == 10
    assert calls["assistant_parent_id"] == 9


@pytest.mark.asyncio
@pytest.mark.parametrize("history_window", [None, 0, 1, 20])
async def test_bounded_execution_preserves_recent_memory_context(
    test_db: Session, test_user: User, monkeypatch, history_window: int | None
) -> None:
    import asyncio

    from app.core.config import settings
    from app.services.chat.trigger import lifecycle
    from app.services.memory import build_context_messages
    from app.services.openapi import chat_session

    task = _build_existing_task(task_id=1385, user_id=test_user.id)
    rows = []
    for message_id in range(1, 7):
        role = SubtaskRole.USER if message_id % 2 else SubtaskRole.ASSISTANT
        rows.append(
            Subtask(
                id=message_id,
                task_id=task.id,
                user_id=test_user.id,
                team_id=1256,
                title=f"history-{message_id}",
                bot_ids=[],
                role=role,
                message_id=message_id,
                parent_id=message_id - 1,
                status=(
                    SubtaskStatus.COMPLETED
                    if message_id <= 4
                    else SubtaskStatus.CANCELLED
                ),
                prompt=f"prompt-{message_id}",
                result={"value": f"answer-{message_id}"},
                created_at=datetime(2026, 1, 1),
            )
        )
    test_db.add(task)
    test_db.add_all(rows)
    test_db.flush()
    team = SimpleNamespace(
        id=1256, user_id=test_user.id, name="quickstart", namespace="default"
    )
    monkeypatch.setattr(lifecycle, "_load_team_crd", lambda _team: None)
    monkeypatch.setattr(lifecycle, "get_bot_ids_from_team", lambda _db, _team: [])
    monkeypatch.setattr(settings, "MEMORY_CONTEXT_MESSAGES", 3)

    session = lifecycle.prepare_execution_session(
        db=test_db,
        user=test_user,
        team=team,
        input_text="current-message",
        task_id=task.id,
        task_params=TaskCreationParams(
            message="current-message", history_window=history_window
        ),
        commit=False,
    )

    expected_ids = (
        list(range(1, 7))
        if history_window is None
        else list(range(1, 7))[-history_window:] if history_window else []
    )
    assert [row.id for row in session.existing_subtasks] == expected_ids
    assert [row.id for row in session.memory_history] == (
        list(range(1, 7)) if history_window is None else [4, 3]
    )
    assert session.user_subtask.message_id == 7
    assert session.assistant_subtask.message_id == 8
    context = build_context_messages(
        db=test_db,
        existing_subtasks=session.memory_history,
        current_message=session.user_subtask.prompt,
        current_user=test_user,
        is_group_chat=False,
        context_limit=3,
    )
    expected_history = (
        [
            {"role": "assistant", "content": "answer-2"},
            {"role": "user", "content": "prompt-1"},
        ]
        if history_window is None
        else [
            {"role": "user", "content": "prompt-3"},
            {"role": "assistant", "content": "answer-4"},
        ]
    )
    assert context == expected_history + [
        {"role": "user", "content": "current-message"}
    ]
    assert context == build_context_messages(
        db=test_db,
        existing_subtasks=rows if history_window is None else rows[::-1],
        current_message=session.user_subtask.prompt,
        current_user=test_user,
        is_group_chat=False,
        context_limit=3,
    )

    saved = asyncio.Event()
    save = AsyncMock(side_effect=lambda **kwargs: saved.set())
    monkeypatch.setattr(
        "app.services.memory.get_memory_manager",
        lambda: SimpleNamespace(is_enabled=True, save_user_message_async=save),
    )
    monkeypatch.setattr(chat_session, "prepare_execution_session", lambda **kw: session)
    setup = chat_session.setup_chat_session(
        db=test_db,
        user=test_user,
        team=team,
        model_info={},
        input_text="current-message",
        tool_settings={"enable_chat_bot": True},
        task_id=task.id,
    )
    await asyncio.wait_for(saved.wait(), timeout=1)
    save.assert_awaited_once()
    assert save.await_args.kwargs["messages"] == context
    assert setup.existing_subtasks is session.existing_subtasks


@pytest.mark.asyncio
async def test_create_task_and_subtasks_resets_existing_task_status_to_pending(
    test_db: Session,
    test_user: User,
):
    task = _build_existing_task(task_id=1385, user_id=test_user.id)
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    team = SimpleNamespace(
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(message="restart the service")

    with (
        patch(
            "app.services.chat.trigger.lifecycle.get_bot_ids_from_team",
            return_value=[1255],
        ),
        patch(
            "app.services.chat.storage.task_manager.initialize_redis_chat_history",
            new=AsyncMock(),
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            task_id=task.id,
            should_trigger_ai=True,
        )

    status = result.task.json["status"]
    assert status["status"] == "PENDING"
    assert status["progress"] == 0
    assert status["errorMessage"] == ""
    assert result.assistant_subtask is not None


@pytest.mark.asyncio
async def test_create_task_and_subtasks_allows_pipeline_confirm_to_skip_status_check(
    test_db: Session,
    test_user: User,
):
    task = _build_existing_running_task(task_id=2469, user_id=test_user.id)
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)

    team = SimpleNamespace(
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="continue to the next pipeline stage",
        skip_status_check=True,
    )

    with (
        patch(
            "app.services.chat.trigger.lifecycle.get_bot_ids_from_team",
            return_value=[1255],
        ),
        patch(
            "app.services.chat.storage.task_manager.initialize_redis_chat_history",
            new=AsyncMock(),
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            task_id=task.id,
            should_trigger_ai=True,
        )

    status = result.task.json["status"]
    assert status["status"] == "PENDING"
    assert status["progress"] == 0
    assert result.assistant_subtask is not None


@pytest.mark.asyncio
async def test_create_task_and_subtasks_keeps_explicit_pipeline_confirm_message(
    test_db: Session,
    test_user: User,
):
    task = _build_existing_running_task(task_id=2470, user_id=test_user.id)
    test_db.add(task)
    test_db.add(
        Subtask(
            user_id=test_user.id,
            task_id=task.id,
            team_id=1256,
            title="User message",
            bot_ids=[1255],
            role=SubtaskRole.USER,
            executor_namespace="",
            executor_name="",
            prompt="hello",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=1,
            parent_id=0,
            error_message="",
            result=None,
            completed_at=datetime.now(),
        )
    )
    test_db.add(
        Subtask(
            user_id=test_user.id,
            task_id=task.id,
            team_id=1256,
            title="Previous assistant response",
            bot_ids=[1255],
            role=SubtaskRole.ASSISTANT,
            executor_namespace="",
            executor_name="",
            prompt="",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=2,
            parent_id=1,
            error_message="",
            result={"value": "Hello from stage one."},
            completed_at=datetime.now(),
        )
    )
    test_db.commit()
    test_db.refresh(task)

    team = SimpleNamespace(
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    explicit_message = "Manual pipeline handoff:\n\nHello from stage one."
    params = TaskCreationParams(
        message=explicit_message,
        pipeline_bot_ids=[1257],
        previous_bot_id=1255,
        pipeline_context_passing="none",
        skip_status_check=True,
    )

    with (
        patch(
            "app.services.chat.storage.task_manager.initialize_redis_chat_history",
            new=AsyncMock(),
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            task_id=task.id,
            should_trigger_ai=True,
        )

    assert result.user_subtask.prompt == explicit_message
    assert result.assistant_subtask is not None
    assert result.assistant_subtask.prompt == ""


@pytest.mark.asyncio
async def test_create_task_and_subtasks_uses_pipeline_context_when_confirm_message_empty(
    test_db: Session,
    test_user: User,
):
    task = _build_existing_running_task(task_id=2471, user_id=test_user.id)
    test_db.add(task)
    test_db.add(
        Subtask(
            user_id=test_user.id,
            task_id=task.id,
            team_id=1256,
            title="User message",
            bot_ids=[1255],
            role=SubtaskRole.USER,
            executor_namespace="",
            executor_name="",
            prompt="Build a release checklist.",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=1,
            parent_id=0,
            error_message="",
            result=None,
            completed_at=datetime.now(),
        )
    )
    test_db.add(
        Subtask(
            user_id=test_user.id,
            task_id=task.id,
            team_id=1256,
            title="Previous assistant response",
            bot_ids=[1255],
            role=SubtaskRole.ASSISTANT,
            executor_namespace="",
            executor_name="",
            prompt="",
            status=SubtaskStatus.COMPLETED,
            progress=100,
            message_id=2,
            parent_id=1,
            error_message="",
            result={"value": "Stage 1 found three release risks."},
            completed_at=datetime.now(),
        )
    )
    test_db.commit()
    test_db.refresh(task)

    team = SimpleNamespace(
        id=1256,
        user_id=test_user.id,
        name="quickstart",
        namespace="default",
    )
    params = TaskCreationParams(
        message="",
        pipeline_bot_ids=[1257],
        previous_bot_id=1255,
        pipeline_context_passing="original_and_previous",
        skip_status_check=True,
    )

    with (
        patch(
            "app.services.chat.storage.task_manager.initialize_redis_chat_history",
            new=AsyncMock(),
        ),
        patch(
            "app.services.memory.is_memory_enabled_for_user",
            return_value=False,
        ),
        patch(
            "app.services.chat.trigger.group_chat.is_task_group_chat",
            return_value=False,
        ),
    ):
        result = await create_task_and_subtasks(
            db=test_db,
            user=test_user,
            team=team,
            message=params.message,
            params=params,
            task_id=task.id,
            should_trigger_ai=True,
        )

    assert result.assistant_subtask is not None
    assert result.user_subtask.prompt == (
        "Original user request:\nBuild a release checklist.\n\n"
        "Previous stage output:\nStage 1 found three release risks."
    )
    assert result.assistant_subtask.prompt == ""
