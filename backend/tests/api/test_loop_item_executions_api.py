# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Focused API tests for LoopItem execution ownership."""

import hashlib
import json
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Response
from sqlalchemy.orm import Session

from app.api.endpoints import loop_item_executions
from app.models.delivery import (
    CloudProject,
    Delivery,
    LoopItem,
    ProjectChatAgent,
)
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.models.user import User
from app.models.wework_notification import WeworkNotification
from app.schemas.project_chat import (
    LoopItemExecutionAssignmentStatus,
    LoopItemExecutionBatchCreate,
    LoopItemExecutionBatchItem,
)
from app.services.collaboration_human_assignments import (
    collaboration_human_assignment_status,
)
from tests.utils.collaboration import authorize_project, authorize_project_agent


def test_runtime_write_back_authorizes_execution_owner(
    test_db: Session,
    test_user: User,
) -> None:
    agent_creator = User(
        user_name="agent-creator",
        password_hash="unused",
        email="agent-creator@example.com",
        is_active=True,
        git_info=None,
    )
    test_db.add(agent_creator)
    test_db.flush()
    execution = LoopItemExecution(
        loop_item_id="issue-write-back",
        cloud_project_id="73",
        executor_owner_user_id=test_user.id,
        agent_id="shared-agent",
        status="claimed",
    )
    test_db.add(execution)
    test_db.commit()
    test_db.refresh(execution)

    authorized = loop_item_executions._require_run_owner(
        test_db,
        project_id=73,
        execution_id=execution.id,
        user_id=test_user.id,
    )

    assert authorized.id == execution.id
    with pytest.raises(HTTPException) as error:
        loop_item_executions._require_run_owner(
            test_db,
            project_id=73,
            execution_id=execution.id,
            user_id=agent_creator.id,
        )
    assert error.value.status_code == 403


@pytest.fixture
def collaboration_dispatch(
    monkeypatch: pytest.MonkeyPatch,
    test_db: Session,
    test_user: User,
) -> SimpleNamespace:
    push = Mock()
    monkeypatch.setattr(loop_item_executions, "push_project_chat_message", push)
    monkeypatch.setattr("app.core.async_utils.schedule_async_task", Mock())
    public_id = str(uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key=f"MIXED{uuid4().hex[:4].upper()}",
        name="Mixed collaboration batch",
        description="",
        created_by_user_id=test_user.id,
        storage_prefix=f"projects/{public_id}",
        metadata_json={},
        next_item_number=2,
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.flush()
    manager = ProjectChatAgent(
        id=f"manager-{uuid4().hex}",
        cloud_project_id=project.id,
        title="Manager",
        name="Manager",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={"wegent_team_id": 1001},
    )
    authorize_project_agent(test_db, manager)
    worker = ProjectChatAgent(
        id=f"worker-{uuid4().hex}",
        cloud_project_id=project.id,
        title="Worker",
        name="Worker",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={"wegent_team_id": 1002},
    )
    authorize_project_agent(test_db, worker)
    reviewer = ProjectChatAgent(
        id=f"reviewer-{uuid4().hex}",
        cloud_project_id=project.id,
        title="Reviewer",
        name="Reviewer",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={"wegent_team_id": 1003},
    )
    authorize_project_agent(test_db, reviewer)
    group = {
        "id": "group-1",
        "leader": {"kind": "agent", "id": "1001"},
        "members": [
            {"kind": "agent", "id": "1001"},
            {"kind": "agent", "id": "1002"},
            {"kind": "agent", "id": "1003"},
            {"kind": "human", "id": str(test_user.id)},
        ],
    }
    parent = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Parent Issue",
        description="",
        status="in_progress",
        priority="none",
        created_by_user_id=test_user.id,
        metadata_json={
            "collaboration_group": {"id": "group-1", "name": "Mixed team"},
            "collaboration_group_assignment_key": "assignment-1",
        },
    )
    manager_execution = LoopItemExecution(
        loop_item_id=parent.id,
        cloud_project_id=str(project.id),
        agent_id="",
        executor_owner_user_id=test_user.id,
        assigner_user_id=test_user.id,
        runtime_device_id="manager-device",
        runtime_instance_id="manager-instance",
        runtime_task_id="manager-runtime-1",
        execution_environment="cloud",
        execution_payload=json.dumps(
            {
                "runtime_selection": {
                    "executor_kind": "collaboration_group_dispatch",
                },
                "origin_context": {
                    "dispatch_kind": "collaboration_group",
                    "dispatch_role": "manager",
                    "manager_agent_id": manager.id,
                    "dispatch_id": "dispatch-1",
                    "run_id": "collaboration-group:assignment-1",
                    "collaboration_group_id": "group-1",
                    "collaboration_group": group,
                },
            }
        ),
        status="running",
    )
    device = Kind(
        kind="Device",
        namespace="default",
        name="manager-device",
        user_id=test_user.id,
        is_active=True,
        json={"spec": {"deviceType": "cloud"}},
    )
    test_db.add_all([manager, worker, reviewer, parent, manager_execution, device])
    test_db.commit()
    runtime_activity = ProjectChatMessage(
        message_id=str(uuid4()),
        client_message_id=str(uuid4()),
        project_id=str(project.id),
        task_id=parent.id,
        sender_type="agent",
        sender_id=manager.id,
        sender_name=manager.name,
        message_type="agent_chunk",
        content="",
        metadata_json={"execution_id": manager_execution.id, "run_status": "running"},
        agent_id=manager.id,
        runtime_device_id=manager_execution.runtime_device_id,
        runtime_task_id=f"{manager_execution.runtime_task_id}-manager-initial",
        status="streaming",
    )
    test_db.add(runtime_activity)
    test_db.commit()
    return SimpleNamespace(
        project=project,
        parent=parent,
        manager=manager,
        worker=worker,
        reviewer=reviewer,
        execution=manager_execution,
        runtime_activity=runtime_activity,
        push=push,
    )


def test_collaboration_batch_records_activity_and_persists_human_fact(
    monkeypatch: pytest.MonkeyPatch,
    test_db: Session,
    test_user: User,
    collaboration_dispatch: SimpleNamespace,
) -> None:
    project = collaboration_dispatch.project
    parent = collaboration_dispatch.parent
    manager = collaboration_dispatch.manager
    worker = collaboration_dispatch.worker
    manager_execution = collaboration_dispatch.execution
    runtime_activity = collaboration_dispatch.runtime_activity
    push = collaboration_dispatch.push

    values = LoopItemExecutionBatchCreate(
        loop_item_id=parent.id,
        dispatch_id="dispatch-1",
        round_id="round-1",
        manager_runtime_task_id="manager-runtime-1-manager-initial",
        manager_agent_id=manager.id,
        items=[
            LoopItemExecutionBatchItem(
                assignment_id="agent-assignment",
                title="Agent task",
                instructions="Collect evidence.",
                assignee_type="agent",
                assignee_id=worker.id,
            ),
            LoopItemExecutionBatchItem(
                assignment_id="human-assignment",
                title="Human task",
                instructions="Provide business approval.",
                assignee_type="human",
                assignee_id=str(test_user.id),
                workflow_stage_id="approval",
            ),
        ],
    )

    leader_assignment = LoopItemExecutionBatchCreate(
        loop_item_id=parent.id,
        dispatch_id="dispatch-1",
        round_id="leader-round",
        manager_runtime_task_id="manager-runtime-1-manager-initial",
        manager_agent_id=manager.id,
        items=[
            LoopItemExecutionBatchItem(
                assignment_id="manager-cannot-execute",
                title="Manager task",
                instructions="This must be rejected.",
                assignee_type="agent",
                assignee_id=manager.id,
            )
        ],
    )
    with pytest.raises(HTTPException) as error:
        loop_item_executions.enqueue_execution_batch(
            project.id, leader_assignment, test_db, test_user
        )
    assert error.value.status_code == 422
    assert error.value.detail == (
        "Collaboration group leader cannot execute an assignment"
    )

    first = loop_item_executions.enqueue_execution_batch(
        project.id, values, test_db, test_user
    )
    test_db.refresh(parent)
    first_version = parent.version
    assert parent.assignee_user_id == test_user.id
    assert not parent.assignee_agent_id
    assert parent.assignee_team_id is None
    projected = loop_item_executions.loop_item_service.response_values(
        test_db, parent, test_user.id
    )
    assert projected["assignee_group_id"] is None
    assert parent.metadata_json["collaboration_group"]["id"] == "group-1"
    history_entry = parent.metadata_json["assignment_history"][-1]
    assert history_entry["to_type"] == "user"
    assert history_entry["by_user_id"] == test_user.id
    assert history_entry["by_agent_id"] == str(manager.id)
    assert history_entry["by_agent_name"] == (manager.title or manager.name)
    second = loop_item_executions.enqueue_execution_batch(
        project.id, values, test_db, test_user
    )

    test_db.refresh(parent)
    assert parent.version == first_version
    assert "assignments" not in first
    assert len(first["human_assignments"]) == 1
    assert first["human_assignments"][0]["assignee_type"] == "human"
    assert (
        test_db.query(LoopItemExecution)
        .filter(LoopItemExecution.agent_id == worker.id)
        .count()
        == 0
    )
    human_assignment_id = first["human_assignments"][0]["human_assignment_id"]
    assert second["human_assignments"][0]["human_assignment_id"] == human_assignment_id
    assert test_db.query(LoopItem).filter(LoopItem.parent_id == parent.id).count() == 0
    notifications = (
        test_db.query(WeworkNotification)
        .filter(
            WeworkNotification.user_id == test_user.id,
            WeworkNotification.kind == "issue_dispatch_assignment",
        )
        .all()
    )
    assert len(notifications) == 1
    assert notifications[0].payload["humanAssignmentId"] == human_assignment_id
    assert notifications[0].payload["itemId"] == parent.id
    activities = (
        test_db.query(ProjectChatMessage)
        .filter(
            ProjectChatMessage.task_id == parent.id,
            ProjectChatMessage.sender_id == manager.id,
        )
        .all()
    )
    assert len(activities) == 2
    assignment_activity = next(
        activity
        for activity in activities
        if activity.metadata_json.get("activity_type") == "manager_assignment"
    )
    assert assignment_activity.id != runtime_activity.id
    assignments = assignment_activity.metadata_json["dispatch_assignments"]
    assert assignments[0]["agent_name"] == "Worker"
    assert assignments[1]["human_user_name"] == test_user.user_name
    from app.services.collaboration_human_assignments import _round_human_task_bindings

    round_binding = _round_human_task_bindings(test_db, [parent]).get(parent.id)
    assert round_binding == {
        "humanAssignmentId": human_assignment_id,
        "dispatchId": "dispatch-1",
        "dispatchRoundId": "round-1",
        "assignmentId": "human-assignment",
    }
    push.assert_called_once()
    assert push.call_args.args[0]["metadata"]["dispatch_assignments"] == assignments
    test_db.refresh(manager_execution)
    assert manager_execution.status == "running"

    runtime_activity.metadata_json = {"run_status": "completed"}
    test_db.commit()

    push.reset_mock()
    running = loop_item_executions.report_collaboration_assignment_status(
        project.id,
        LoopItemExecutionAssignmentStatus(
            loop_item_id=parent.id,
            dispatch_id="dispatch-1",
            round_id="round-1",
            assignment_id="agent-assignment",
            runtime_device_id="manager-device",
            runtime_task_id="manager-runtime-1-member-round-1-agent-assignment",
            status="running",
        ),
        Response(),
        test_db,
        test_user,
    )
    assert running["changed"] is True
    assert running["message"]["sender"]["name"] == "Worker"
    assert running["message"]["metadata"]["workflow_task_title"] == "Agent task"
    assert running["message"]["metadata"]["dispatch_role"] == "member"
    assert running["message"]["runtimeAddress"] == {
        "deviceId": "manager-device",
        "taskId": "manager-runtime-1-member-round-1-agent-assignment",
    }
    push.assert_called_once()

    push.reset_mock()
    completed = loop_item_executions.report_collaboration_assignment_status(
        project.id,
        LoopItemExecutionAssignmentStatus(
            loop_item_id=parent.id,
            dispatch_id="dispatch-1",
            round_id="round-1",
            assignment_id="agent-assignment",
            runtime_device_id="manager-device",
            runtime_task_id="manager-runtime-1-member-round-1-agent-assignment",
            status="completed",
            result="Agent evidence delivered.",
        ),
        Response(),
        test_db,
        test_user,
    )
    assert completed["changed"] is True
    assert completed["message"]["content"] == "Agent evidence delivered."
    assert completed["message"]["metadata"]["run_status"] == "completed"
    push.assert_called_once()
    test_db.refresh(parent)
    assert parent.status == "in_progress"
    test_db.refresh(manager_execution)
    assert manager_execution.status == "running"

    push.reset_mock()
    duplicate = loop_item_executions.report_collaboration_assignment_status(
        project.id,
        LoopItemExecutionAssignmentStatus(
            loop_item_id=parent.id,
            dispatch_id="dispatch-1",
            round_id="round-1",
            assignment_id="agent-assignment",
            runtime_device_id="manager-device",
            runtime_task_id="manager-runtime-1-member-round-1-agent-assignment",
            status="completed",
            result="Agent evidence delivered.",
        ),
        Response(),
        test_db,
        test_user,
    )
    assert duplicate["changed"] is False
    push.assert_not_called()

    from app.schemas.delivery import LoopItemTaskBind

    binding = loop_item_executions.loop_item_service.bind_task(
        test_db,
        parent.id,
        LoopItemTaskBind(
            deviceId="human-device",
            taskId="human-runtime-task",
            taskTitle="Human task",
            **round_binding,
        ),
        test_user.id,
    )
    assert binding.human_assignment_id == human_assignment_id
    assert binding.dispatch_round_id == "round-1"
    delivery = Delivery(
        id=str(uuid4()),
        loop_item_id=parent.id,
        created_by_user_id=test_user.id,
        source_task_binding_id=str(binding.id),
        source_task_snapshot={},
        status="delivered",
        markdown_object_key="human-delivery.md",
    )
    test_db.add(delivery)
    test_db.commit()
    monkeypatch.setattr(
        collaboration_human_assignment_status.__globals__["delivery_service"],
        "read_markdown",
        lambda _delivery: "Business evidence delivered.",
    )
    status_result = {
        "items": [
            collaboration_human_assignment_status(
                test_db,
                project_id=project.id,
                issue_id=parent.id,
                human_assignment_id=human_assignment_id,
            )
        ]
    }

    assert status_result["items"][0]["assignee_type"] == "human"
    assert status_result["items"][0]["work_id"] == (
        f"human_assignment:{human_assignment_id}"
    )
    assert status_result["items"][0]["status"] == "completed"
    assert status_result["items"][0]["human_user_id"] == test_user.id
    assert status_result["items"][0]["delivery_id"] == delivery.id
    assert status_result["items"][0]["result"] == "Business evidence delivered."


@pytest.mark.parametrize("outcome", ["completed", "failed", "cancelled"])
def test_agent_only_batch_waits_for_explicit_manager_decision(
    test_db: Session,
    test_user: User,
    collaboration_dispatch: SimpleNamespace,
    outcome: str,
) -> None:
    fixture = collaboration_dispatch
    execution = fixture.execution
    execution.status = "claimed"
    execution.observed_state = "accepted"
    execution.sync_state = "diverged"
    execution.error_message = "Runtime returned unrecognized status 'missing'"
    test_db.commit()
    loop_item_executions.enqueue_execution_batch(
        fixture.project.id,
        LoopItemExecutionBatchCreate(
            loop_item_id=fixture.parent.id,
            dispatch_id="dispatch-1",
            round_id="round-1",
            manager_runtime_task_id="manager-runtime-1-manager-initial",
            manager_agent_id=fixture.manager.id,
            items=[
                LoopItemExecutionBatchItem(
                    assignment_id="agent-assignment",
                    title="Agent work",
                    instructions="Collect evidence.",
                    assignee_type="agent",
                    assignee_id=fixture.worker.id,
                ),
                LoopItemExecutionBatchItem(
                    assignment_id="reviewer-assignment",
                    title="Review evidence",
                    instructions="Check the collected evidence.",
                    assignee_type="agent",
                    assignee_id=fixture.reviewer.id,
                ),
            ],
        ),
        test_db,
        test_user,
    )
    values = LoopItemExecutionAssignmentStatus(
        loop_item_id=fixture.parent.id,
        dispatch_id="dispatch-1",
        round_id="round-1",
        assignment_id="agent-assignment",
        runtime_device_id="manager-device",
        runtime_task_id="manager-runtime-1-member-round-1-agent-assignment",
        status=outcome,
        result="Member evidence" if outcome == "completed" else "",
        error="Member failed" if outcome == "failed" else "",
    )
    loop_item_executions.report_collaboration_assignment_status(
        fixture.project.id, values, Response(), test_db, test_user
    )
    test_db.refresh(execution)
    test_db.refresh(fixture.parent)
    assert execution.status == "claimed"
    assert fixture.parent.status == "in_progress"
    values = values.model_copy(
        update={
            "assignment_id": "reviewer-assignment",
            "runtime_task_id": "manager-runtime-1-member-round-1-reviewer-assignment",
            "status": "completed",
            "result": "Review evidence",
            "error": "",
        }
    )
    loop_item_executions.report_collaboration_assignment_status(
        fixture.project.id, values, Response(), test_db, test_user
    )
    test_db.refresh(execution)
    test_db.refresh(fixture.parent)
    assert execution.status == "claimed"
    assert fixture.parent.status == "in_progress"
    assert fixture.parent.assignee_agent_id == fixture.worker.id
    assert test_db.query(LoopItemExecution).count() == 1
    version = execution.version
    duplicate = loop_item_executions.report_collaboration_assignment_status(
        fixture.project.id, values, Response(), test_db, test_user
    )
    test_db.refresh(execution)
    assert duplicate["changed"] is False
    assert execution.version == version


@pytest.mark.parametrize("human", [False, True])
def test_collaboration_round_owner_records_assignment_without_new_execution(
    test_db: Session, test_user: User, human: bool
) -> None:
    from app.services.collaboration_round_assignment import assign_round_owner
    from app.services.issue_assignments import issue_assignment_service

    public_id = str(uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key=f"OWNER{uuid4().hex[:4].upper()}",
        name="Owner round",
        created_by_user_id=test_user.id,
        storage_prefix=f"projects/{public_id}",
        metadata_json={},
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.flush()
    agent = ProjectChatAgent(
        id=f"agent-{uuid4().hex}",
        cloud_project_id=project.id,
        name="Worker",
        title="Worker",
        status="active",
        created_by_user_id=test_user.id,
    )
    authorize_project_agent(test_db, agent)
    item = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=project.id,
        sequence_number=1,
        title="Issue",
        status="in_progress",
        priority="none",
        created_by_user_id=test_user.id,
        metadata_json={"collaboration_group": {"id": "g"}},
    )
    test_db.add_all([agent, item])
    test_db.flush()
    assignments = [
        {"assignee_type": "agent", "agent_id": agent.id, "agent_name": "Worker"}
    ]
    if human:
        assignments.append(
            {
                "assignee_type": "human",
                "human_user_id": test_user.id,
                "human_user_name": test_user.user_name,
            }
        )
    assign_round_owner(
        test_db, item=item, assignments=assignments, user_id=test_user.id
    )
    test_db.flush()
    assert item.assignee_user_id == (test_user.id if human else None)
    assert item.assignee_agent_id == ("" if human else agent.id)
    active = issue_assignment_service.active_for_issue(test_db, item.id)
    assert len(active) == 1
    assert active[0].member_type == ("human" if human else "agent")
    assert (
        test_db.query(LoopItemExecution)
        .filter(LoopItemExecution.loop_item_id == item.id)
        .count()
        == 0
    )
    assert test_db.query(LoopItem).filter(LoopItem.parent_id == item.id).count() == 0


@pytest.mark.parametrize(
    "omitted", [(), ("model",), ("execution_policy",), ("execution_policy", "model")]
)
def test_server_round_replays_human_receipt_and_rejects_changed_list(
    omitted: tuple[str, ...],
    test_db: Session,
    test_user: User,
    collaboration_dispatch: SimpleNamespace,
) -> None:
    scenario = collaboration_dispatch
    from fastapi.encoders import jsonable_encoder

    from tests.services.test_loop_item_assignment import _collaboration_group, _make_bot

    group, leader, worker = _collaboration_group(test_db, scenario.project, test_user)
    outside = _make_bot(test_db, scenario.project, test_user)
    scenario.execution.runtime_device_id = leader.device_id
    scenario.execution.agent_id = leader.id
    intent = scenario.execution.execution_intent
    intent["origin_context"].update(
        manager_agent_id=leader.id,
        collaboration_group=jsonable_encoder(group),
        collaboration_group_id=group["id"],
    )
    scenario.parent.metadata_json = {
        **scenario.parent.metadata_json,
        "collaboration_group": {"id": group["id"]},
    }
    device = (
        test_db.query(Kind)
        .filter_by(
            kind="Device",
            name=leader.device_id,
            namespace="default",
            user_id=test_user.id,
        )
        .one()
    )
    model = {"runtime": "codex", "provider": "openai", "model_id": "model-x"}
    device.json = {
        "spec": {
            "deviceType": "local",
            "runnerCatalog": {
                "models": [{**model, "label": "Model X", "local_model_id": "local-x"}]
            },
        }
    }
    worker.metadata_json = {
        **worker.metadata_json,
        "execution_policy": {"mode": "user_select"},
        "model_policy": {"mode": "user_select"},
    }
    intent["origin_context"]["runner_selection"] = {
        "execution_policy": {"mode": "fixed", "environment_id": str(device.id)},
        "model": model,
    }
    if omitted:
        choices = intent["origin_context"]["runner_selection"]
        for key in omitted:
            del choices[key]
        intent["origin_context"]["runner_selection"] = choices or None
        intent["runtime_selection"].update(
            resolved_environment_id=str(device.id),
            runner_routing={
                "execution_policy": {"mode": "project_pool"},
                "model": model,
            },
        )
    intent["origin_context"]["dispatch_protocol_version"] = 2
    scenario.execution.execution_payload = json.dumps(intent)
    test_db.commit()
    from app.mcp_server.auth import authenticate_mcp_token
    from app.mcp_server.tools.wework_space_assignment import (
        ManagerHandoff,
        prepare_manager_handoff,
    )
    from app.services.auth.task_token import create_task_token

    token = authenticate_mcp_token(
        create_task_token(
            0,
            0,
            test_user.id,
            test_user.user_name,
            device_manager_execution_id=scenario.execution.id,
        )
    )
    from app.schemas.project_chat import LoopItemAssign
    from app.schemas.runner_routing import RunnerSelection
    from app.services.loop_item_unread import content_revision
    from app.services.loop_items.service import loop_item_service

    def ordinary_assignment(
        selected: RunnerSelection | None,
        handoff: ManagerHandoff | None,
        target: str = worker.id,
    ) -> None:
        loop_item_service.assign(
            test_db,
            project_id=scenario.project.id,
            item_id=scenario.parent.id,
            user_id=test_user.id,
            values=LoopItemAssign(
                version=scenario.parent.version,
                runner_selection=selected,
                assignee_type="agent",
                assignee_id=target,
            ),
            on_agent_enqueued=handoff,
            commit=False,
        )

    with test_db.begin_nested() as savepoint:
        selected, handoff = prepare_manager_handoff(
            test_db, token, scenario.project.id, scenario.parent.id, worker.id
        )
        assert selected.model.model_id == model["model_id"]
        assert selected.execution_policy.environment_id == str(device.id)
        assert scenario.execution.status == "running"

        previous_revision = content_revision(scenario.parent.metadata_json)
        ordinary_assignment(selected, handoff)
        test_db.refresh(scenario.parent)
        persisted = scenario.parent.metadata_json
        assert persisted["assignment_history"][-1]["to_id"] == worker.id
        # Both assignment and manager completion advance the revision.
        assert content_revision(persisted) == previous_revision + 2
        assert persisted["ai_state"]["status"] == "completed"
        completed = handoff.completed
        assert completed is scenario.execution
        assert completed.status == "completed"
        # Failed assignment must leave the dispatch runnable.
        savepoint.rollback()
    test_db.refresh(scenario.execution)
    assert scenario.execution.status == "running"
    with test_db.begin_nested() as savepoint:
        selected, handoff = prepare_manager_handoff(
            test_db,
            token,
            scenario.project.id,
            scenario.parent.id,
            outside.id,
        )
        assert selected is None
        ordinary_assignment(selected, handoff, outside.id)
        assert handoff.completed is scenario.execution
        assert scenario.execution.status == "completed"
        savepoint.rollback()
    test_db.refresh(scenario.execution)
    # A completed dispatch in storage must supersede the cached running row.
    dispatch_row = test_db.query(LoopItemExecution).filter_by(id=scenario.execution.id)
    with test_db.begin_nested() as savepoint:
        dispatch_row.update({"status": "completed"}, synchronize_session=False)
        assert scenario.execution.status == "running"
        with pytest.raises(ValueError, match="no longer current"):
            prepare_manager_handoff(
                test_db, token, scenario.project.id, scenario.parent.id, worker.id
            )
        with pytest.raises(ValueError, match="no longer current"):
            prepare_manager_handoff(
                test_db, token, scenario.project.id, scenario.parent.id, "outside-group"
            )
        savepoint.rollback()
    test_db.refresh(scenario.execution)
    assert prepare_manager_handoff(
        test_db, token, scenario.project.id, "other", worker.id
    ) == (None, None)
    command = LoopItemExecutionBatchItem(
        assignment_id="human:1",
        title="Review",
        instructions="Verify",
        assignee_type="human",
        assignee_id=str(test_user.id),
    )
    values = LoopItemExecutionBatchCreate(
        loop_item_id=scenario.parent.id,
        dispatch_id="dispatch-1",
        round_id="round:1",
        manager_runtime_task_id="manager-runtime-1-manager-initial",
        manager_agent_id=leader.id,
        items=[
            command,
            command.model_copy(
                update={
                    "assignment_id": "agent:1",
                    "assignee_type": "agent",
                    "assignee_id": worker.id,
                }
            ),
        ],
    )

    def submit(request):
        return loop_item_executions.enqueue_execution_batch(
            scenario.project.id,
            request,
            test_db,
            test_user,
        )

    with pytest.raises(HTTPException) as duplicate:
        submit(values.model_copy(update={"items": [command, command]}))
    assert duplicate.value.status_code == 422
    with pytest.raises(HTTPException) as bad_stage:
        submit(
            values.model_copy(
                update={
                    "items": [
                        command.model_copy(update={"workflow_stage_id": "unknown"})
                    ]
                }
            )
        )
    assert bad_stage.value.status_code == 422
    old_trigger = ProjectChatMessage(
        message_id="preceding-round-comment",
        project_id=str(scenario.project.id),
        task_id=scenario.parent.id,
        sender_type="user",
    )
    test_db.add(old_trigger)
    test_db.flush()
    receipt = submit(values)
    with test_db.begin_nested() as savepoint:
        selected, handoff = prepare_manager_handoff(
            test_db, token, scenario.project.id, scenario.parent.id, worker.id
        )
        ordinary_assignment(selected, None)
        ordinary_assignment(selected, handoff)
        assert handoff.completed is None
        assert scenario.execution.status == "running"
        savepoint.rollback()
    # A device manager reuses its session while each resumed turn has a distinct ID.
    next_id = hashlib.sha256(b'["dispatch-1","round:1"]').hexdigest()
    trigger = ProjectChatMessage(
        message_id="manager-owner-reply",
        project_id=str(scenario.project.id),
        task_id=scenario.parent.id,
        sender_type="user",
    )
    reply = LoopItemExecution(
        cloud_project_id=trigger.project_id,
        loop_item_id=trigger.task_id,
        agent_id=leader.id,
        status="claimed",
        executor_owner_user_id=scenario.execution.executor_owner_user_id,
        runtime_task_id=values.manager_runtime_task_id,
        execution_payload=json.dumps(
            {
                "origin_context": {
                    "dispatch_role": "manager",
                    "dispatch_id": values.dispatch_id,
                    "collaboration_dispatch_execution_id": scenario.execution.id,
                    "comment_trigger_message_id": trigger.message_id,
                }
            }
        ),
    )
    test_db.add_all([trigger, reply])
    test_db.flush()
    with test_db.begin_nested() as savepoint:
        trigger.sender_id = str(test_user.id)
        reply.assigner_user_id = test_user.id
        reply.execution_scope = f"comment:{trigger.message_id}"
        reply.runtime_device_id = scenario.execution.runtime_device_id
        intent = reply.execution_intent
        intent["origin_context"].update(
            comment_user_id=test_user.id, comment_continue_task_id=reply.runtime_task_id
        )
        reply.execution_payload = json.dumps(intent)
        test_db.flush()
        reply_token = authenticate_mcp_token(
            create_task_token(
                0,
                0,
                test_user.id,
                test_user.user_name,
                device_manager_execution_id=reply.id,
            )
        )
        selected, handoff = prepare_manager_handoff(
            test_db, reply_token, scenario.project.id, scenario.parent.id, worker.id
        )
        assert selected.model.model_id == model["model_id"]
        assert handoff is None
        savepoint.rollback()
    reply_turn = f"{reply.runtime_task_id}-execution-{reply.id}"
    for turn_id, detail in [
        ("initial-turn", "Manager turn does not follow the current round"),
        (next_id, "Assigned work is still pending"),
        (reply_turn, "Assigned work is still pending"),
        (
            f"wrong-session-execution-{reply.id}",
            "Manager turn does not follow the current round",
        ),
    ]:
        with pytest.raises(HTTPException) as gated:
            submit(
                values.model_copy(
                    update={"round_id": "round:2", "manager_turn_id": turn_id}
                )
            )
        assert gated.value.detail == detail
    intent = reply.execution_intent
    intent["origin_context"]["comment_trigger_message_id"] = old_trigger.message_id
    reply.execution_payload = json.dumps(intent)
    with pytest.raises(HTTPException) as stale:
        submit(
            values.model_copy(
                update={"round_id": "round:2", "manager_turn_id": reply_turn}
            )
        )
    assert stale.value.detail == "Manager turn does not follow the current round"
    execution_id = receipt["agent_assignments"][0]["execution_id"]
    assert test_db.get(LoopItemExecution, execution_id).agent_id == worker.id
    assert submit(values) == receipt
    with pytest.raises(HTTPException) as changed:
        submit(
            values.model_copy(
                update={"items": [command.model_copy(update={"instructions": "Other"})]}
            )
        )
    assert changed.value.status_code == 409
    member = test_db.get(LoopItemExecution, execution_id)
    route = member.runtime_selection["runner_routing"]
    assert route["execution_policy"]["environment_id"] == str(device.id)
    assert route["model"]["model_id"] == model["model_id"]
    assert member.runtime_origin_context["workflow_task_title"] == "Review"
    assert (
        member.runtime_origin_context["execution_prompt"]
        == "任务标题：Review\n\n执行要求：Verify"
    )
    assert member.runtime_origin_context["dispatch_protocol_version"] == 2
    scenario.parent.metadata_json = {
        **scenario.parent.metadata_json,
        "collaboration_group_assignment_key": "new-assignment",
    }
    test_db.commit()
    claimed = loop_item_executions.loop_item_execution_service.claim_next_for_device(
        test_db,
        execution_device_id=worker.device_id,
        environment=member.execution_environment,
        runtime_instance_id="revoked-claim",
        owner_user_id=test_user.id,
    )
    assert claimed is None or claimed.id != execution_id
    assert member.status == "queued"
    with pytest.raises(HTTPException) as stale:
        prepare_manager_handoff(
            test_db, token, scenario.project.id, scenario.parent.id, worker.id
        )
    assert stale.value.status_code == 409


def test_human_leader_submits_and_finishes_round_from_issue(
    test_db: Session,
    test_user: User,
    collaboration_dispatch: SimpleNamespace,
) -> None:
    from fastapi import Request

    from app.schemas.project_chat import LoopItemExecutionManagerDecision
    from app.services.issue_coordination import (
        coordination_activity,
        current_dispatch_id,
    )
    from tests.services.test_loop_item_assignment import _collaboration_group

    project, issue = collaboration_dispatch.project, collaboration_dispatch.parent
    group, _, worker = _collaboration_group(test_db, project, test_user)
    leader = {"kind": "human", "id": str(test_user.id)}
    group["leader"] = leader
    record = test_db.get(Kind, int(group["id"]))
    record.json = {**record.json, "spec": {**record.json["spec"], "leader": leader}}
    issue.metadata_json = {
        "collaboration_group": {"id": group["id"]},
        "collaboration_group_assignment_key": "example",
    }
    dispatch_id = current_dispatch_id(issue)
    coordination_activity(test_db, issue, dispatch_id, group)
    test_db.commit()
    request = Request({"type": "http", "state": {"user_session_id": test_user.id}})
    values = LoopItemExecutionBatchCreate(
        loop_item_id=issue.id,
        dispatch_id=dispatch_id,
        round_id="1",
        items=[
            LoopItemExecutionBatchItem(
                assignment_id="review",
                assignee_type="agent",
                assignee_id=worker.id,
                title="Review",
                instructions="Verify",
            )
        ],
    )
    with pytest.raises(HTTPException) as denied:
        loop_item_executions.enqueue_execution_batch(
            project.id, values, test_db, test_user
        )
    assert denied.value.status_code == 403
    receipt = loop_item_executions.enqueue_execution_batch(
        project.id, values, test_db, test_user, request
    )
    with pytest.raises(HTTPException) as changed:
        loop_item_executions.enqueue_execution_batch(
            project.id,
            LoopItemExecutionBatchCreate.model_validate(
                {
                    **values.model_dump(),
                    "runner_selection": {"execution_policy": {"mode": "project_pool"}},
                }
            ),
            test_db,
            test_user,
            request,
        )
    assert changed.value.status_code == 409
    execution = test_db.get(
        LoopItemExecution, receipt["agent_assignments"][0]["execution_id"]
    )
    detail = loop_item_executions.loop_item_service.response_values(
        test_db, issue, test_user.id
    )["coordination"]
    assert detail["waitingForMembers"]
    assert not detail["canCoordinate"]
    assert detail["assignments"][0]["executionId"] == execution.id
    assert detail["assignments"][0]["status"] == execution.status
    decision = LoopItemExecutionManagerDecision(
        loop_item_id=issue.id,
        dispatch_id=dispatch_id,
        round_id="2",
        idempotency_key="finish",
        target_status="in_review",
        reason="Verified",
    )
    with pytest.raises(HTTPException) as unfinished:
        loop_item_executions.decide_collaboration_issue_status(
            project.id, decision, test_db, test_user, request
        )
    assert unfinished.value.status_code == 409
    execution.status = "completed"
    test_db.commit()
    response = loop_item_executions.decide_collaboration_issue_status(
        project.id, decision, test_db, test_user, request
    )
    assert response["comment"] is None
    assert response["item"]["coordination"]["canCoordinate"] is False
    issue.status = "completed"
    test_db.commit()
    assert (
        loop_item_executions.decide_collaboration_issue_status(
            project.id, decision, test_db, test_user, request
        )
        == response
    )
    test_db.refresh(issue)
    assert issue.status == "completed"


def test_device_manager_token_is_bound_to_the_claimed_dispatch(collaboration_dispatch):
    from app.services.issue_coordination import require_machine_task_scope

    dispatch = collaboration_dispatch.execution
    dispatch.execution_environment = "local"
    require_machine_task_scope(0, dispatch, dispatch.id)
    for scope in (None, dispatch.id + 1):
        with pytest.raises(HTTPException) as denied:
            require_machine_task_scope(0, dispatch, scope)
        assert denied.value.status_code == 403
    dispatch.execution_environment = "wegent"
    with pytest.raises(HTTPException) as denied:
        require_machine_task_scope(0, dispatch, dispatch.id)
    assert denied.value.status_code == 403


def test_managed_turn_uses_assistant_task_binding_and_receipt_owner(
    test_db: Session, test_user: User, collaboration_dispatch: SimpleNamespace
) -> None:
    from app.models.subtask import Subtask, SubtaskRole
    from app.models.task import TaskResource
    from app.services.issue_coordination import managed_turn_scope, require_manager_turn

    dispatch = collaboration_dispatch.execution
    tasks = [
        TaskResource(
            user_id=test_user.id, kind="Task", name=name, namespace="default", json={}
        )
        for name in ["manager", "unrelated"]
    ]
    test_db.add_all(tasks)
    test_db.flush()
    assistants = [
        Subtask(
            user_id=test_user.id,
            task_id=task.id,
            team_id=1,
            title="Review",
            bot_ids=[],
            role=SubtaskRole.ASSISTANT,
        )
        for task in [tasks[0], tasks[0], tasks[1]]
    ]
    test_db.add_all(assistants)
    test_db.flush()
    old, active, unrelated = assistants
    dispatch.backend_task_id = tasks[0].id
    dispatch.status = "running"
    tasks[0].json = {
        "metadata": {
            "labels": {
                "projectRobotExecutionId": str(dispatch.id),
                "projectAutomationSubtaskId": str(old.id),
                "projectAutomationManagerSubtaskId": str(active.id),
            }
        }
    }
    test_db.flush()

    def check(assistant, receipt=None):
        current, _ = managed_turn_scope(test_db, dispatch, tasks[0].id, assistant.id)
        require_manager_turn(current, assistant.id, receipt)

    check(active)
    check(old, {"manager_runtime_task_id": str(old.id)})
    for assistant, receipt in [
        (old, None),
        (old, {"manager_runtime_task_id": str(active.id)}),
        (unrelated, {"manager_runtime_task_id": str(unrelated.id)}),
    ]:
        with pytest.raises(HTTPException) as denied:
            check(assistant, receipt)
        assert denied.value.status_code == 403
