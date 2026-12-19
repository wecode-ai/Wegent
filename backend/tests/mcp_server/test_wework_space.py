# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Wegent board automation MCP provider-routing contracts."""

from __future__ import annotations

import json
import uuid
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.api.endpoints.project_incoming_hooks import _event_view
from app.mcp_server.auth import MCPAuthInfo, authenticate_mcp_token
from app.mcp_server.tools import wework_space
from app.mcp_server.tools.wework_space_batch import dispatch as dispatch_batch
from app.models.delivery import (
    CloudProject,
    LoopItem,
    ProjectAutomationRule,
    ProjectAutomationRun,
    ProjectChatAgent,
    ProjectIncomingEvent,
    ProjectIncomingHook,
)
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.task import TaskResource
from app.models.user import User
from app.services import collaboration_manager_decisions
from app.services.auth.task_token import create_task_token
from app.services.board_tools import candidates
from app.services.issue_assignments import issue_assignment_service
from app.services.project_automation_execution import project_automation_execution
from app.services.project_incoming_hooks import project_incoming_hook_service
from tests.utils.collaboration import authorize_project, authorize_project_agent


@pytest.mark.parametrize("name", ["list_board_items", "search_board_items"])
def test_issue_query_tool_descriptions_distinguish_personal_tasks(name: str) -> None:
    if name == "search_board_items":
        from app.services.board_tools.protocol import TOOLS

        description = TOOLS[name]["description"]
    else:
        tool = getattr(wework_space, name)
        description = tool._mcp_tool_info["description"]

    assert "Issues (事项)" in description
    assert "distinct from personal tasks and conversations" in description
    assert "project and Issue ID" in description
    assert "queried project has no matching Issues" in description


class _SessionContext:
    def __init__(self, db: Session) -> None:
        self._db = db

    def __enter__(self) -> Session:
        return self._db

    def __exit__(self, exc_type: object, *_args: object) -> None:
        if exc_type is not None:
            self._db.rollback()


def _project(db: Session, user: User, *, provider: str) -> CloudProject:
    public_id = str(uuid.uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key=f"MCP{uuid.uuid4().hex[:6].upper()}",
        name="Managed board",
        description="",
        created_by_user_id=user.id,
        storage_prefix=f"projects/{public_id}",
        metadata_json={"task_provider": provider},
    )
    authorize_project(db, project)
    db.add(project)
    db.commit()
    db.refresh(project)
    return project


def _token(user: User) -> MCPAuthInfo:
    return MCPAuthInfo(
        user_id=user.id,
        user_name=user.user_name,
        auth_type="task",
        task_id=1,
        subtask_id=2,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("human_round_owner", [False, True])
async def test_update_issue_status_is_scoped_to_manager_board_task(
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    human_round_owner: bool,
) -> None:
    project = _project(test_db, test_user, provider="local")
    manager = ProjectChatAgent(
        id="manager-agent",
        cloud_project_id=project.id,
        title="Issue manager",
        name="Issue manager",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={"runtime": "codex"},
    )
    authorize_project_agent(test_db, manager)
    item = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Review executor results",
        status="in_progress",
        priority="medium",
        created_by_user_id=test_user.id,
        metadata_json={
            "collaboration_group": {
                "id": "group-1",
                "name": "Managed group",
            },
            "collaboration_group_assignment_key": "assignment-1",
        },
    )
    dispatch = LoopItemExecution(
        loop_item_id=item.id,
        cloud_project_id=str(project.id),
        executor_owner_user_id=test_user.id,
        assigner_user_id=test_user.id,
        execution_payload=json.dumps(
            {
                "runtime_selection": {
                    "executor_kind": "collaboration_group_dispatch",
                },
                "origin_context": {
                    "dispatch_kind": "collaboration_group",
                    "dispatch_id": "dispatch-1",
                    "manager_agent_id": manager.id,
                    "run_id": "collaboration-group:assignment-1",
                    "collaboration_group_id": "group-1",
                    "collaboration_group": {
                        "id": "group-1",
                        "name": "Managed group",
                        "leader": {"kind": "agent", "id": manager.id},
                        "members": [],
                    },
                },
            }
        ),
        status="completed",
        runtime_device_id="manager-device",
        runtime_task_id="codex-queue-manager",
    )
    rule = _status_rule(project, test_user)
    test_db.add_all([manager, item, dispatch, rule])
    test_db.commit()
    if human_round_owner:
        from app.services.collaboration_round_assignment import assign_round_owner

        assign_round_owner(
            test_db,
            item=item,
            assignments=[
                {
                    "assignee_type": "human",
                    "human_user_id": test_user.id,
                    "human_user_name": test_user.user_name,
                }
            ],
            user_id=test_user.id,
        )
        test_db.commit()
    labels = {
        "source": "project_automation",
        "weworkSpaceProjectId": str(project.id),
        "weworkSpaceTaskId": item.id,
        "dispatchId": "dispatch-1",
        "dispatchRole": "manager",
        "managerAgentId": manager.id,
    }
    monkeypatch.setattr(
        collaboration_manager_decisions,
        "push_project_chat_message",
        lambda *_args, **_kwargs: None,
    )
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(wework_space, "_task_labels", lambda *_args: labels)

    result = wework_space.update_issue_status(
        _token(test_user),
        "decision-1",
        "in_review",
        "Executor evidence is ready for confirmation.",
        "执行结果已满足验收条件，请确认。",
    )

    assert result["id"] == item.id
    assert result["status"] == "in_review"
    comment = (
        test_db.query(ProjectChatMessage)
        .filter(ProjectChatMessage.task_id == item.id)
        .one()
    )
    assert comment.sender_id == manager.id
    assert comment.sender_name == "Issue manager"
    assert comment.content == "执行结果已满足验收条件，请确认。"
    assert comment.runtime_device_id == "manager-device"
    assert comment.runtime_task_id == "codex-queue-manager-manager-initial"
    assert comment.metadata_json == {
        "dispatch_role": "manager",
        "activity_type": "manager_status_comment",
        "dispatch_id": "dispatch-1",
        "target_status": "in_review",
        "reason": "Executor evidence is ready for confirmation.",
    }
    event = test_db.query(ProjectIncomingEvent).one()
    assert event.status == "received"
    assert event.metadata_json["payload"]["previous_status"] == "in_progress"
    automation_dispatch = AsyncMock()
    monkeypatch.setattr(project_automation_execution, "dispatch", automation_dispatch)
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )

    assert await project_incoming_hook_service.check_pending(test_db) == 1

    run = test_db.query(ProjectAutomationRun).one()
    assert run.parent_id == rule.id
    assert run.task_id == item.id
    assert event.status == "processed"
    automation_dispatch.assert_awaited_once()
    labels["dispatchRole"] = "executor"
    with pytest.raises(ValueError, match="not a dispatch manager"):
        wework_space.update_issue_status(
            _token(test_user),
            "decision-2",
            "completed",
            "Executors cannot decide the Issue status.",
        )


def _status_rule(project: CloudProject, user: User) -> ProjectAutomationRule:
    return ProjectAutomationRule(
        cloud_project_id=project.id,
        title="Review handler",
        status="enabled",
        created_by_user_id=user.id,
        metadata_json={
            "trigger_type": "event",
            "event_type": "task.status_changed",
            "event_config": {
                "transition": "any",
                "statuses": ["in_review"],
                "execution_target": "existing_issue",
            },
        },
    )


def _creation_rule(project: CloudProject, user: User) -> ProjectAutomationRule:
    destination = {"project_id": "1002", "automation_id": "accept"}
    return ProjectAutomationRule(
        id="source",
        cloud_project_id=str(project.id),
        title="Triage",
        status="enabled",
        created_by_user_id=user.id,
        metadata_json={
            "trigger_type": "event",
            "event_type": "task.created",
            "event_config": {
                "execution_target": "existing_issue",
                "feedback_handoff": destination,
            },
            "dispatch_target": {"kind": "human", "id": str(user.id), "name": "Owner"},
            "feedback_handoff_grant": {
                "source_project_id": str(project.id),
                "source_rule_id": "source",
                "user_id": user.id,
                "revision": "original",
                "destination": destination,
            },
        },
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("fake_im_session_cache")
async def test_mcp_explicit_agent_queues_once_without_a_default_human_run(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    robot = ProjectChatAgent(
        id="robot-2",
        cloud_project_id=project.id,
        title="Agent",
        name="Agent",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={"runtime": "codex"},
    )
    authorize_project_agent(test_db, robot)
    rule = _creation_rule(project, test_user)
    rule.metadata_json.pop("feedback_handoff_grant")
    rule.metadata_json["event_config"].pop("feedback_handoff")
    test_db.add(rule)
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )
    item = {"title": "Assigned", "assignee_agent_id": robot.id, "request_id": "one"}
    for _ in range(2):
        created = await wework_space.create_board_item(
            _token(test_user), item, str(project.id)
        )
        assert created["assignee_agent_id"] == robot.id
    assert test_db.query(LoopItemExecution).one().status == "queued"
    assert test_db.query(ProjectIncomingEvent).count() == 0
    assert test_db.query(ProjectAutomationRun).count() == 0


@pytest.mark.asyncio
@pytest.mark.usefixtures("fake_im_session_cache")
@pytest.mark.parametrize("source", ["wework", "local"])
async def test_mcp_creation_selection_is_per_entry_and_keeps_ordinary_dispatch(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    project = _project(test_db, test_user, provider="local")
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    token = _token(test_user)
    previous = {"title": "Before authorization", "request_id": "previous"}
    await wework_space.create_board_item(token, previous, str(project.id))
    rule = _creation_rule(project, test_user)
    hook = ProjectIncomingHook(
        id="wework-hook",
        cloud_project_id=project.id,
        created_by_user_id=test_user.id,
        status="active",
        source="wework",
        metadata_json={"collection_mode": "internal"},
    )
    other = ProjectAutomationRule(
        id="ordinary",
        cloud_project_id=project.id,
        title="Ordinary",
        status="enabled",
        created_by_user_id=test_user.id,
        metadata_json={
            "trigger_type": "event",
            "event_type": "task.created",
            "event_config": {
                "sources": [source],
                "subscription_id": hook.id,
                "tags": ["review"],
                "priorities": ["high"],
            },
        },
    )
    test_db.add_all([hook, rule, other])
    test_db.commit()
    await wework_space.create_board_item(token, previous, str(project.id))
    personal = {"title": "Mine", "personal_task": True}
    await wework_space.create_board_item(token, personal, str(project.id))
    assert test_db.query(ProjectIncomingEvent).count() == 0
    space = {"project_store": "backend", "space_id": str(project.id)}
    review = {"tags": ["review"], "priority": "high"}
    items = [
        ("ambiguous", review),
        ("stale", {"automation_rule_id": other.id}),
        ("conflict", {"assignee_user_id": test_user.id, "automation_rule_id": rule.id}),
        ("selected", {**review, "automation_rule_id": rule.id}),
        ("ordinary", {**review, "automation_rule_id": other.id}),
        ("assigned", {"assignee_user_id": test_user.id}),
        ("workflow", {"workflow": {"stage_mode": "dag"}}),
        ("candidate", {"tags": ["feedback-candidate"]}),
        (
            "repeated",
            {"tags": ["feedback:area:assistant", " feedback:area:assistant "]},
        ),
    ]
    request = {
        "operation_key": "choices",
        "items": [
            {"request_id": key, "space": space, "item": {"title": key, **values}}
            for key, values in items
        ],
    }
    preview = dispatch_batch(
        "batch_create_board_items", token, {**request, "preview": True}
    )
    assert test_db.query(LoopItem).count() == 2
    choices = preview["results"][0]["error"]["candidates"]
    assert sorted(choices, key=lambda entry: entry["id"]) == [
        {"id": other.id, "name": other.title},
        {"id": rule.id, "name": rule.title},
    ]
    result = dispatch_batch("batch_create_board_items", token, request)
    assert result["counts"]["succeeded"] == 6, result
    errors = [entry["error"] for entry in result["results"] if not entry["committed"]]
    assert [error["code"] for error in errors] == [
        "automation_selection_required",
        "automation_selection_stale",
        "automation_selection_stale",
    ]
    assert all("candidates" not in error for error in errors)
    assert test_db.query(LoopItem).count() == 8
    await wework_space.create_board_item(
        token,
        {"title": "Manual selection", "assignment_pending": True, **review},
        str(project.id),
    )
    assert test_db.query(LoopItem).count() == 9
    receipts = {
        event.metadata_json["payload"]["title"]: event
        for event in test_db.query(ProjectIncomingEvent)
    }
    assert set(receipts) == {"selected", "ordinary", "candidate", "repeated"}
    assert receipts["selected"].metadata_json["feedback_handoff_revision"] == "original"
    assert receipts["ordinary"].metadata_json["automation_id"] == other.id
    for key in ("ordinary", "candidate", "repeated"):
        assert "feedback_handoff_revision" not in receipts[key].metadata_json
        assert receipts[key].status == "queued"
        assert _event_view(receipts[key]).status == "received"
        assert receipts[key].storage_prefix.startswith("evt:py:0:")
    monkeypatch.setattr(project_automation_execution, "dispatch", AsyncMock())
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )
    assert await project_incoming_hook_service.check_pending(test_db) == 3
    assert receipts["selected"].status == "queued"
    assert _event_view(receipts["selected"]).status == "received"
    assert receipts["ordinary"].status == "processed"
    assert test_db.query(ProjectAutomationRun).filter_by(
        parent_id=other.id
    ).one().task_id == (receipts["ordinary"].metadata_json["payload"]["id"])


@pytest.mark.asyncio
async def test_update_board_item_queues_and_dispatches_status_automation(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    item = LoopItem(
        cloud_project_id=project.id,
        title="Enter review through MCP",
        sequence_number=1,
        priority="medium",
        status="in_progress",
        created_by_user_id=test_user.id,
    )
    rule = _status_rule(project, test_user)
    test_db.add_all([item, rule])
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))

    result = await wework_space.update_board_item(
        _token(test_user),
        {"version": item.version, "status": "in_review"},
        space_id=str(project.id),
        item_id=item.id,
    )

    assert result["status"] == "in_review"
    event = test_db.query(ProjectIncomingEvent).one()
    assert event.status == "received"
    assert event.metadata_json["payload"]["previous_status"] == "in_progress"
    dispatch = AsyncMock()
    monkeypatch.setattr(project_automation_execution, "dispatch", dispatch)
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )

    assert await project_incoming_hook_service.check_pending(test_db) == 1

    run = test_db.query(ProjectAutomationRun).one()
    assert run.parent_id == rule.id
    assert run.task_id == item.id
    assert event.status == "processed"
    dispatch.assert_awaited_once()


def test_local_board_comment_uses_internal_provider(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    item = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Coordinate this task",
        status="pending",
        priority="medium",
        created_by_user_id=test_user.id,
    )
    test_db.add(item)
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(
        wework_space,
        "_board_context",
        lambda *_: {"space_id": str(project.id), "item_id": item.id},
    )

    comment = wework_space.add_board_item_comment(
        _token(test_user), "Please check the plan"
    )

    assert comment["body"] == "Please check the plan"


def test_local_project_tools_use_canonical_loop_item_service(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    item = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=str(project.id),
        sequence_number=1,
        title="Read the real board task",
        description="Full details",
        status="inbox",
        priority="high",
        created_by_user_id=test_user.id,
        metadata_json={"tags": ["automation"]},
    )
    test_db.add(item)
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))

    listed = wework_space.list_board_items(_token(test_user), str(project.id))
    detail = wework_space.get_board_item(_token(test_user), str(project.id), item.id)

    assert [value["id"] for value in listed] == [item.id]
    assert detail["description"] == "Full details"
    assert detail["tags"] == ["automation"]


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["executor", "member", "worker"])
async def test_current_context_resolves_space_and_item_from_authenticated_task(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch, role: str
) -> None:
    project = _project(test_db, test_user, provider="local")
    item = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=str(project.id),
        sequence_number=1,
        title="Bound board task",
        status="inbox",
        priority="none",
        created_by_user_id=test_user.id,
    )
    task = TaskResource(
        user_id=test_user.id,
        kind="Task",
        name="member-task",
        namespace="default",
        json={
            "metadata": {
                "labels": {
                    "source": "project_automation",
                    "weworkSpaceProjectId": str(project.id),
                    "weworkSpaceTaskId": item.id,
                    "dispatchRole": role,
                }
            }
        },
    )
    rule = _creation_rule(project, test_user)
    project.next_item_number = 2
    test_db.add_all([item, task, rule])
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    token = authenticate_mcp_token(
        create_task_token(task.id, 2, test_user.id, test_user.user_name)
    )
    assert token is not None
    with pytest.raises(ValueError, match="cannot enumerate participating Issues"):
        wework_space.list_board_items(token, participating=True)
    with pytest.raises(ValueError, match="not a dispatch manager"):
        wework_space.update_issue_status(token, "decision", "completed", "Reviewed")
    with pytest.raises(HTTPException) as denied:
        await wework_space.create_board_item(
            token, {"title": "Outside my assignment", "automation_rule_id": rule.id}
        )
    assert denied.value.status_code == 403
    assert denied.value.detail["code"] == "scope_violation"
    with pytest.raises(HTTPException) as edit:
        wework_space.update_space(token, {"version": project.version, "name": "Edited"})
    assert edit.value.detail["code"] == "scope_violation"
    assert test_db.query(LoopItem).one().id == item.id
    assert test_db.query(ProjectIncomingEvent).count() == 0
    assert test_db.query(ProjectAutomationRun).count() == 0
    context = wework_space.get_current_context(token)

    assert context["space_id"] == str(project.id)
    assert context["item_id"] == item.id
    assert context["space"]["name"] == "Managed board"
    assert context["space_ref"] == {
        "project_store": "backend",
        "space_id": str(project.id),
    }
    assert context["item"]["title"] == "Bound board task"


def test_project_details_expose_assignable_members(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    project.metadata_json = {
        **dict(project.metadata_json or {}),
        "member_capabilities": {str(test_user.id): "Owns product decisions"},
    }
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(
        candidates.project_chat_service,
        "list_agents",
        lambda *_args, **_kwargs: [
            SimpleNamespace(
                id="robot-1",
                name="Backend robot",
                runtime="wegent",
                capability_description="Builds Python APIs",
            )
        ],
    )

    details = wework_space.get_assignment_candidates(_token(test_user), str(project.id))

    assert details["members"] == [
        {
            "id": test_user.id,
            "name": test_user.user_name,
            "role": "Maintainer",
            "capability": "Owns product decisions",
        }
    ]
    assert details["robots"] == [
        {
            "id": "robot-1",
            "name": "Backend robot",
            "runtime": "wegent",
            "capability": "Builds Python APIs",
        }
    ]
    assert details["groups"] == []


async def test_manager_mcp_assignment_to_human_exposes_task_identity_before_start(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(
        "app.services.project_incoming_hooks."
        "project_incoming_hook_service.ingest_internal",
        AsyncMock(),
    )

    created = await wework_space.create_board_item(
        _token(test_user),
        {
            "title": "Human evidence review",
            "description": "Review the evidence and submit a decision.",
            "status": "pending",
        },
        str(project.id),
    )
    assigned = await wework_space.assign_board_item(
        _token(test_user),
        "user",
        str(test_user.id),
        str(project.id),
        str(created["id"]),
    )

    assert assigned["assignee_user_id"] == test_user.id
    assert assigned["status"] == "pending"
    assert "human_work" not in assigned
    assignments = issue_assignment_service.active_for_issue(test_db, assigned["id"])
    assert len(assignments) == 1
    assignment_id = assignments[0].id
    assert assigned["human_task_binding"] == {
        "humanAssignmentId": str(
            uuid.uuid5(
                uuid.NAMESPACE_URL,
                f"wegent:direct-human:{assigned['id']}:{assignment_id}",
            )
        ),
        "dispatchId": f"direct-human:{assignment_id}",
        "dispatchRoundId": "direct",
        "assignmentId": assignment_id,
    }


async def test_external_project_tools_route_list_read_and_assignment_to_provider(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    project = _project(test_db, test_user, provider="gitlab")
    item_id = f"{project.project_key}-7"
    current = {
        "id": item_id,
        "cloud_project_id": str(project.id),
        "sequence_number": 7,
        "parent_id": None,
        "title": "Provider issue",
        "description": "Provider-owned details",
        "status": "in_progress",
        "priority": "medium",
        "tags": ["external"],
        "assignee_user_id": None,
        "assignee_agent_id": None,
        "assignee_team_id": None,
        "due_at": None,
        "sort_order": 0,
        "created_by_user_id": test_user.id,
        "current_delivery_id": None,
        "version": 7,
        "created_at": datetime.now(),
        "updated_at": datetime.now(),
        "completed_at": None,
    }
    calls: list[tuple[str, object]] = []

    def list_items(_db, project_id, user_id):
        calls.append(("list", (project_id, user_id)))
        return [dict(current)]

    def get_item(_db, requested_id, user_id):
        calls.append(("get", (requested_id, user_id)))
        return dict(current)

    def assign_item(_db, requested_id, user_id, values):
        calls.append(("assign", (requested_id, user_id, values)))
        current["assignee_user_id"] = int(values.assignee_id)

    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(wework_space.external_loop_item_provider, "list", list_items)
    monkeypatch.setattr(wework_space.external_loop_item_provider, "get", get_item)
    monkeypatch.setattr(
        wework_space.external_loop_item_provider,
        "assign",
        assign_item,
    )

    listed = wework_space.list_board_items(_token(test_user), str(project.id))
    detail = wework_space.get_board_item(_token(test_user), str(project.id), item_id)
    assigned = await wework_space.assign_board_item(
        _token(test_user),
        "user",
        str(test_user.id),
        str(project.id),
        item_id,
    )

    assert listed[0]["description"] == "Provider-owned details"
    assert detail["id"] == item_id
    assert assigned["assignee_user_id"] == test_user.id
    assert [name for name, _ in calls] == ["list", "get", "get", "assign", "get"]
    assigned_item_id, assigned_user_id, assign_values = calls[-2][1]
    assert assigned_item_id == item_id
    assert assigned_user_id == test_user.id
    assert assign_values.assignee_type == "user"


async def test_board_robot_task_can_assign_item_to_another_project_robot(
    test_db: Session, test_user: User, monkeypatch
) -> None:
    project = _project(test_db, test_user, provider="local")
    robot = ProjectChatAgent(
        id="robot-2",
        cloud_project_id=project.id,
        title="Implementation robot",
        name="Implementation robot",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={"runtime": "codex"},
    )
    authorize_project_agent(test_db, robot)
    item = LoopItem(
        id=f"{project.project_key}-2",
        cloud_project_id=str(project.id),
        sequence_number=2,
        title="Delegate this task",
        status="inbox",
        priority="none",
        created_by_user_id=test_user.id,
    )
    test_db.add_all([robot, item])
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(
        wework_space,
        "_board_context",
        lambda *_args, **_kwargs: {
            "source": "project_automation",
            "space_id": str(project.id),
            "item_id": item.id,
        },
    )

    assigned = await wework_space.assign_board_item(
        _token(test_user), "agent", robot.id
    )

    assert assigned["assignee_agent_id"] == robot.id


@pytest.mark.parametrize("url", [None, "wework://boards"])
def test_notification_tool_sends_to_self_without_project_context(
    test_db, test_user, monkeypatch, url
):
    from app.models.wework_notification import WeworkNotification

    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr("app.core.async_utils.schedule_async_task", lambda *_: None)

    result = wework_space.send_notification(
        _token(test_user), "Greeting", "你好", url=url
    )

    assert result["url"] == url
    row = test_db.get(WeworkNotification, result["id"])
    assert row.user_id == test_user.id
    assert row.body == "你好"


def test_notification_tool_uses_bound_project_and_current_user(
    test_db, test_user, monkeypatch
):
    from app.models.wework_notification import WeworkNotification

    project = _project(test_db, test_user, provider="internal")
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    monkeypatch.setattr(
        wework_space, "_board_context", lambda *_: {"space_id": str(project.id)}
    )
    monkeypatch.setattr("app.core.async_utils.schedule_async_task", lambda *_: None)

    result = wework_space.send_notification(
        _token(test_user), "Review failed", "Please review"
    )

    assert result["url"] == f"wework://boards/{project.id}"
    assert test_db.get(WeworkNotification, result["id"]).user_id == test_user.id
    with pytest.raises(ValueError, match="Space does not match"):
        wework_space.send_notification(
            _token(test_user), "Review", "Wrong project", space_id="999"
        )
