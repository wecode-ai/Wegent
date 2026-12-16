"""Group replies retain their native conversation and durable dispatch grant."""

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from app.models.delivery import LoopItemTaskBinding, LoopNode, ProjectChatAgent
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.schemas.issue_activity_comment import CollaborationPublicReply
from app.schemas.project_chat import (
    LoopItemExecutionAssignmentStatus,
    ProjectChatCommentExecution,
    ProjectChatMention,
)
from app.schemas.runtime_work import RuntimeTaskCreateRequest, RuntimeTranscriptRequest
from app.services.collaboration_member_activity import (
    project_collaboration_member_activity,
)
from app.services.collaboration_round_assignment import assign_round_owner
from app.services.loop_item_executions.service import loop_item_execution_service
from app.services.project_chat.collaboration_replies import publish_collaboration_reply
from app.services.project_chat.comment_execution import _execution, execute_comment
from app.services.project_chat.issue_comments import (
    add_issue_comment,
    list_issue_comments,
)
from app.services.project_chat.runtime_binding import collaboration_manager_task_id
from app.services.project_chat.session_access import resolve_project_transcript
from tests.services.test_project_comment_execution import comment, scenario
from tests.utils.collaboration import authorize_project_agent


@pytest.fixture
def group_scenario(scenario, monkeypatch):
    s = scenario
    from app.models.resource_member import ResourceMember

    device = (
        s.db.query(Kind)
        .filter_by(
            kind="Device", name="admin-cloud", namespace="default", user_id=s.owner.id
        )
        .one()
    )
    group = {
        "id": "group-1",
        "leader": {"kind": "agent", "id": s.agent.id},
        "members": [],
    }
    record = Kind(
        kind="CollaborationGroup",
        name="Comment group",
        namespace=f"projects/{s.project.id}",
        user_id=s.owner.id,
        is_active=True,
        json={"spec": group},
    )
    s.db.add(record)
    s.db.flush()
    group["id"] = str(record.id)
    s.db.add(
        ResourceMember.create(
            resource_type="CollaborationGroup",
            resource_id=record.id,
            entity_type="project",
            entity_id=str(s.project.id),
            role="Developer",
            status="approved",
        )
    )
    context = {
        "dispatch_kind": "collaboration_group",
        "dispatch_role": "manager",
        "dispatch_id": "group-dispatch-1",
        "dispatch_task_id": s.issue.id,
        "manager_agent_id": s.agent.id,
        "assignment_key": "assignment-1",
        "collaboration_group_id": group["id"],
        "collaboration_group": group,
        "execution_prompt": "Manage this group",
    }
    s.issue.metadata_json = {
        "collaboration_group": group,
        "collaboration_group_assignment_key": "assignment-1",
        "runner_binding": {"environment_id": str(device.id)},
    }
    s.agent.device_id = "admin-cloud"
    s.agent.metadata_json = {
        **s.agent.metadata_json,
        "execution_environment": "cloud",
        "model": "admin-model",
        "model_type": "runtime",
    }
    s.execution.agent_id = ""
    s.execution.execution_payload = json.dumps(
        {
            **s.execution.execution_intent,
            "runtime_selection": {"executor_kind": "collaboration_group_dispatch"},
            "origin_context": context,
        }
    )
    s.root.runtime_task_id = ""
    s.root.runtime_device_id = ""
    s.root.metadata_json = {
        "dispatch_role": "manager",
        "dispatch_id": context["dispatch_id"],
        "activity_type": "manager_status_comment",
    }
    intent = RuntimeTaskCreateRequest.model_validate(s.execution.runtime_request)
    builder = MagicMock(
        side_effect=lambda _db, **kwargs: intent.model_copy(
            update={
                "local_task_id": kwargs["runtime_task_id"],
                "origin": {
                    "dispatchId": context["dispatch_id"],
                    "dispatchRole": "manager",
                    "managerAgentId": s.agent.id,
                },
            }
        )
    )
    monkeypatch.setattr(
        loop_item_execution_service,
        "_runtime_profile_and_context",
        lambda _db, *, execution: (
            SimpleNamespace(build_runtime_request=builder),
            {**context, **execution.runtime_origin_context},
        ),
    )
    monkeypatch.setattr(
        "app.services.loop_item_executions.service.notify_execution_lifecycle",
        MagicMock(),
    )
    s.db.commit()
    return s


@pytest.fixture
def member_scenario(group_scenario):
    s = group_scenario
    agent = ProjectChatAgent(
        id="group-member",
        cloud_project_id=str(s.project.id),
        name="Collector",
        title="Collector",
        device_id="admin-cloud",
        created_by_user_id=s.owner.id,
        status="active",
        metadata_json={
            "runtime": "codex",
            "execution_environment": "cloud",
            "model": "member-model",
            "model_type": "runtime",
        },
    )
    authorize_project_agent(s.db, agent)
    s.db.add(agent)
    device = s.db.query(Kind).filter_by(kind="Device", name="admin-cloud").one()
    device.json = {
        **device.json,
        "spec": {**device.json["spec"], "deviceId": "admin-native"},
    }
    context = dict(s.execution.runtime_origin_context)
    group = {
        **context["collaboration_group"],
        "members": [{"kind": "agent", "id": agent.id}],
    }
    context["collaboration_group"] = group
    record = s.db.get(Kind, int(group["id"]))
    record.json = {"spec": group}
    s.execution.execution_payload = json.dumps(
        {**s.execution.execution_intent, "origin_context": context}
    )
    s.issue.metadata_json = {**s.issue.metadata_json, "collaboration_group": group}
    task_id = f"{s.execution.runtime_task_id}-member-round-1-assignment-1"
    activity(
        s,
        "member-plan",
        activity_type="manager_assignment",
        coordination_round_id="round-1",
        dispatch_assignments=[
            {
                "assignment_id": "assignment-1",
                "assignee_type": "agent",
                "agent_id": agent.id,
                "task_title": "Collect evidence",
                "instructions": "Inspect CPU usage",
                "runtime_task_id": task_id,
            }
        ],
    )
    member = activity(
        s,
        "member-result",
        activity_type="member_execution",
        dispatch_role="member",
        coordination_round_id="round-1",
        assignment_id="assignment-1",
    )
    member.agent_id = member.sender_id = agent.id
    member.sender_name = agent.name
    member.runtime_device_id = "admin-native"
    member.runtime_task_id = task_id
    s.root = member
    s.member_agent = agent
    s.db.commit()
    return s


def activity(s, key, **metadata):
    row = ProjectChatMessage(
        message_id=key,
        client_message_id=key,
        project_id=str(s.project.id),
        task_id=s.issue.id,
        sender_type="agent",
        sender_id=s.agent.id,
        sender_name="Manager",
        agent_id=s.agent.id,
        content="Waiting for a reply",
        message_type="text",
        status="completed",
        metadata_json={
            "dispatch_role": "manager",
            "dispatch_id": "group-dispatch-1",
            **metadata,
        },
    )
    s.db.add(row)
    s.db.flush()
    return row


def test_member_public_reply_uses_recorded_author_and_is_idempotent(member_scenario):
    s = member_scenario
    identity = CollaborationPublicReply(
        dispatch_id="group-dispatch-1",
        device_id="admin-native",
        task_id=s.root.runtime_task_id,
        message_id="native-progress",
    )
    scope = dict(
        user_id=s.owner.id,
        project_id=str(s.project.id),
        item_id=s.issue.id,
        reply_to_comment_id=s.root.message_id,
    )
    result = publish_collaboration_reply(
        s.db, **scope, body="Progress", identity=identity
    )
    replay = publish_collaboration_reply(
        s.db,
        **scope,
        body="Progress",
        identity=identity.model_copy(update={"device_id": "admin-cloud"}),
    )
    assert replay.message_id == result.message_id
    assert result.sender["name"] == s.member_agent.title
    assert result.runtime_address is None
    assert result.metadata["execution_dispatch"] == "comment_only"
    assert result.reply_to_message_id == s.root.message_id
    assert result.root_message_id == s.root.message_id
    public = (
        s.db.query(ProjectChatMessage).filter_by(message_id=result.message_id).one()
    )
    reply = ProjectChatCommentExecution(
        project_id=str(s.project.id),
        task_id=s.issue.id,
        trigger_message_id=result.message_id,
    )
    assert _execution(s.db, reply, public).runtime_task_id == s.root.runtime_task_id
    s.root.content = "Progress"
    s.db.commit()
    comments = list_issue_comments(
        s.db,
        user_id=s.owner.id,
        project_id=str(s.project.id),
        item_id=s.issue.id,
    )
    assert [row["id"] for row in comments if row["body"] == "Progress"] == [
        result.message_id
    ]
    with pytest.raises(HTTPException) as error:
        publish_collaboration_reply(s.db, **scope, body="Changed", identity=identity)
    assert error.value.status_code == 409
    with pytest.raises(HTTPException) as error:
        publish_collaboration_reply(
            s.db,
            **scope,
            body="Wrong device",
            identity=identity.model_copy(update={"device_id": "unknown-device"}),
        )
    assert error.value.status_code == 403


def test_group_root_comment_keeps_agent_authorship_and_mentions(member_scenario):
    s = member_scenario
    scope = dict(
        user_id=s.owner.id,
        user_name=s.owner.user_name,
        project_id=str(s.project.id),
        item_id=s.issue.id,
        body="Root progress",
        collaboration=CollaborationPublicReply(
            dispatch_id="group-dispatch-1",
            device_id="admin-native",
            task_id=s.root.runtime_task_id,
            message_id="explicit-progress",
        ),
    )
    mention = ProjectChatMention(
        type="user", id=str(s.member.id), label=s.member.user_name
    )
    comment = add_issue_comment(s.db, **scope, mentions=[mention])
    assert add_issue_comment(s.db, **scope, mentions=[mention]) == comment
    assert comment["author"] == s.member_agent.title
    assert comment["publication_source"] == "ai"
    assert comment["reply_to_comment_id"] is None
    assert comment["mentions"] == [mention.model_dump(by_alias=True)]
    events = s.db.query(LoopNode).filter_by(
        resource_type="stand_in_issue_event", user_id=s.member.id
    )
    assert [event.metadata_json["commentId"] for event in events] == [comment["id"]]
    with pytest.raises(HTTPException) as error:
        add_issue_comment(s.db, **scope)
    assert error.value.status_code == 409
    outsider = ProjectChatMention(type="user", id="999999999", label="Outsider")
    other_identity = scope["collaboration"].model_copy(update={"message_id": "denied"})
    scope.update(collaboration=other_identity, body="Denied comment")
    with pytest.raises(HTTPException) as denied:
        add_issue_comment(s.db, **scope, mentions=[mention, outsider])
    assert denied.value.status_code == 422
    assert (
        s.db.query(ProjectChatMessage).filter_by(content="Denied comment").count() == 0
    )
    assert (
        s.db.query(LoopNode).filter_by(resource_type="stand_in_issue_event").count()
        == 1
    )


@pytest.mark.parametrize("execution_backed", [False, True])
def test_autonomous_turn_publishes_one_start_and_threads_its_outputs(
    member_scenario, execution_backed
):
    s = member_scenario
    if execution_backed:
        execution = LoopItemExecution(
            cloud_project_id=str(s.project.id),
            loop_item_id=s.issue.id,
            agent_id=s.member_agent.id,
            assigner_user_id=s.owner.id,
            executor_owner_user_id=s.owner.id,
            runtime_task_id="codex-queue-2",
            runtime_device_id="admin-cloud",
            execution_environment="cloud",
            execution_payload=json.dumps(
                {
                    "origin_context": {
                        **s.execution.runtime_origin_context,
                        "dispatch_role": "member",
                        "collaboration_dispatch_execution_id": s.execution.id,
                    }
                }
            ),
        )
        s.db.add(execution)
        s.db.flush()
        s.root.runtime_task_id = execution.runtime_task_id
        s.root.metadata_json = {"execution_id": execution.id, "dispatch_role": "member"}
    s.root.content = "Unpublished progress and mirrored result"
    s.db.commit()
    scope = dict(user_id=s.owner.id, project_id=str(s.project.id), item_id=s.issue.id)
    identity = CollaborationPublicReply(
        dispatch_id="group-dispatch-1",
        device_id="admin-native",
        task_id=s.root.runtime_task_id,
        message_id="turn-a",
        turn_id="turn-a",
        phase="start",
    )
    output = identity.model_copy(update={"message_id": "output-a", "phase": "output"})
    with pytest.raises(HTTPException) as missing:
        publish_collaboration_reply(s.db, **scope, body="Finished", identity=output)
    assert missing.value.status_code == 425

    start = publish_collaboration_reply(
        s.db, **scope, body="开始处理", identity=identity
    )
    result = publish_collaboration_reply(
        s.db, **scope, body="Finished", identity=output
    )
    result_replay = publish_collaboration_reply(
        s.db, **scope, body="Finished", identity=output
    )
    additional = publish_collaboration_reply(
        s.db,
        **scope,
        body="Additional output",
        identity=output.model_copy(update={"message_id": "output-b"}),
    )
    if execution_backed:
        saved = (
            s.db.query(ProjectChatMessage).filter_by(message_id=result.message_id).one()
        )
        assert saved.metadata_json["collaboration_member_execution_id"] == execution.id
        assert (
            saved.metadata_json["collaboration_member_activity_id"] == s.root.message_id
        )
        execution.assigner_user_id = 999999
        s.db.flush()
        with pytest.raises(HTTPException) as revoked:
            publish_collaboration_reply(s.db, **scope, body="Finished", identity=output)
        assert revoked.value.status_code == 403
        execution.assigner_user_id = s.owner.id
        original = execution.execution_intent
        execution.execution_payload = json.dumps(
            {
                **original,
                "origin_context": {
                    **original["origin_context"],
                    "dispatch_id": "other",
                },
            }
        )
        s.db.flush()
        with pytest.raises(HTTPException) as foreign:
            publish_collaboration_reply(s.db, **scope, body="Finished", identity=output)
        assert foreign.value.status_code == 425
    assert start.reply_to_message_id is None
    assert result_replay.message_id == result.message_id
    assert (
        result.reply_to_message_id == additional.reply_to_message_id == start.message_id
    )
    assert result.root_message_id == additional.root_message_id == start.message_id
    assert (
        list_issue_comments(s.db, **scope, message_id=s.root.message_id)[0]["body"]
        == ""
    )


def test_manager_public_reply_hides_the_dispatch_envelopes_copy(group_scenario):
    s = group_scenario
    s.root.sender_id = "collaboration_group_dispatch:group-dispatch-1"
    s.root.agent_id = ""
    s.root.runtime_task_id = f"{s.execution.runtime_task_id}-manager-initial"
    s.root.metadata_json = {"dispatch_role": "manager"}
    s.root.content = "Assigned the first round"
    s.db.commit()
    identity = CollaborationPublicReply(
        dispatch_id="group-dispatch-1",
        device_id=s.execution.runtime_device_id,
        task_id=s.root.runtime_task_id,
        message_id="manager-output",
    )
    scope = dict(user_id=s.owner.id, project_id=str(s.project.id), item_id=s.issue.id)
    published = publish_collaboration_reply(
        s.db, **scope, body=s.root.content, identity=identity
    )
    comments = list_issue_comments(s.db, **scope)
    assert [row["id"] for row in comments if row["body"] == s.root.content] == [
        published.message_id
    ]
    assert next(row for row in comments if row["id"] == s.root.message_id)["body"] == ""
    assert (
        list_issue_comments(s.db, **scope, message_id=s.root.message_id)[0]["body"]
        == ""
    )
    assert [
        row["id"]
        for row in list_issue_comments(s.db, **scope, limit=1, after_sequence=s.root.id)
    ] == [published.message_id]


def test_manager_public_reply_reuses_an_identical_published_status_comment(
    group_scenario,
):
    s = group_scenario
    s.root.runtime_task_id = f"{s.execution.runtime_task_id}-manager-initial"
    s.root.content = "Ready for review"
    s.db.commit()
    scope = dict(user_id=s.owner.id, project_id=str(s.project.id), item_id=s.issue.id)
    identity = CollaborationPublicReply(
        dispatch_id="group-dispatch-1",
        device_id=s.execution.runtime_device_id,
        task_id=s.root.runtime_task_id,
        message_id="manager-status-echo",
    )
    body = s.root.content
    reply = publish_collaboration_reply(s.db, **scope, body=body, identity=identity)
    assert reply.message_id == s.root.message_id

    next_round = activity(s, "next-manager-round", activity_type="manager_execution")
    next_round.runtime_task_id = s.root.runtime_task_id
    s.db.commit()
    replay = publish_collaboration_reply(s.db, **scope, body=body, identity=identity)

    assert replay.message_id == reply.message_id
    assert [
        row["id"] for row in list_issue_comments(s.db, **scope) if row["body"] == body
    ] == [reply.message_id]


@pytest.mark.asyncio
async def test_two_public_threads_guide_one_active_session_and_keep_their_replies(
    member_scenario,
):
    s = member_scenario
    member_run = s.root
    member_run.status = "streaming"
    s.db.commit()
    s.rpc.return_value = {"accepted": True, "turnId": "active-turn"}
    identity = CollaborationPublicReply(
        dispatch_id="group-dispatch-1",
        device_id="admin-native",
        task_id=member_run.runtime_task_id,
        message_id="placeholder",
    )
    scope = dict(user_id=s.owner.id, project_id=str(s.project.id), item_id=s.issue.id)
    for label in ("A", "B"):
        root = publish_collaboration_reply(
            s.db,
            **scope,
            body=f"Discussion {label}",
            identity=identity.model_copy(update={"message_id": f"root-{label}"}),
        )
        s.root = (
            s.db.query(ProjectChatMessage).filter_by(message_id=root.message_id).one()
        )
        request = comment(s, text=f"Follow-up {label}")
        (response,) = await execute_comment(s.db, user_id=s.member.id, request=request)
        assert response.metadata["collaboration_guidance"] is True
        call = s.rpc.call_args.kwargs
        assert call["method"] == "runtime.tasks.guidance"
        assert call["payload"]["taskId"] == member_run.runtime_task_id
        assert call["payload"]["issueCommentId"] == request.trigger_message_id
        if label == "A":
            s.root = (
                s.db.query(ProjectChatMessage)
                .filter_by(message_id=request.trigger_message_id)
                .one()
            )
            clarification = comment(s, text="An additional detail for A")
            (continued,) = await execute_comment(
                s.db, user_id=s.member.id, request=clarification
            )
            assert continued.metadata["collaboration_guidance"] is True
            assert continued.root_message_id == root.message_id
            await_call = s.rpc.call_args.kwargs["payload"]
            assert await_call["taskId"] == member_run.runtime_task_id
            assert await_call["issueCommentId"] == clarification.trigger_message_id
        answer = publish_collaboration_reply(
            s.db,
            **scope,
            body=f"Answer {label}",
            reply_to_comment_id=request.trigger_message_id,
            identity=identity.model_copy(update={"message_id": f"answer-{label}"}),
        )
        assert answer.reply_to_message_id == request.trigger_message_id
        assert answer.root_message_id == root.message_id
        assert (
            s.db.query(ProjectChatMessage)
            .filter_by(message_id=response.message_id)
            .one()
            .status
            == "completed"
        )
    assert s.rpc.await_count == 3


def test_historical_manager_decision_resolves_its_recorded_rounds(group_scenario):
    s = group_scenario
    activity(
        s, "plan-1", activity_type="manager_assignment", coordination_round_id="r1"
    )
    activity(
        s, "plan-2", activity_type="manager_assignment", coordination_round_id="r2"
    )
    decision = activity(s, "decision", activity_type="manager_status_comment")

    resolved = collaboration_manager_task_id(s.db, s.execution, decision)

    assert (
        resolved == "original-session-manager-initial-manager-after-r1-manager-after-r2"
    )
    assert not decision.runtime_task_id


def test_recorded_older_manager_thread_does_not_move_to_latest_round(group_scenario):
    s = group_scenario
    activity(s, "plan", activity_type="manager_assignment", coordination_round_id="r1")
    decision = activity(s, "decision", activity_type="manager_status_comment")
    decision.runtime_task_id = "original-session-manager-initial"

    assert (
        collaboration_manager_task_id(s.db, s.execution, decision)
        == decision.runtime_task_id
    )


def test_unrelated_manager_session_is_rejected(group_scenario):
    s = group_scenario
    s.root.runtime_task_id = "another-private-session"

    with pytest.raises(HTTPException) as error:
        collaboration_manager_task_id(s.db, s.execution, s.root)

    assert error.value.status_code == 409


def test_initial_manager_dispatch_uses_its_persisted_comment_identity(
    group_scenario, monkeypatch
):
    s = group_scenario
    intent = s.execution.execution_intent
    intent["dispatch_request"] = {"kind": "collaboration_group"}
    intent["origin_context"]["comment_trigger_message_id"] = "manager-source-comment"
    s.execution.execution_payload = json.dumps(intent)
    monkeypatch.setattr(
        loop_item_execution_service,
        "_collaboration_member_runtime_profiles",
        lambda *a, **k: [],
    )

    payload = loop_item_execution_service.build_executor_runtime_payload(
        s.db,
        execution=s.execution,
        execution_target_id="admin-cloud",
        executor_device_id="admin-cloud",
    )

    assert payload["dispatchKind"] == "collaboration_group"
    assert (
        payload["managerRuntimeRequest"]["clientUserMessageId"]
        == "manager-source-comment"
    )
    assert (
        payload["managerRuntimeRequest"]["executionRequest"]["client_user_message_id"]
        == "manager-source-comment"
    )
    request = s.compiler.call_args.kwargs["request"]
    assert request.local_task_id == s.execution.runtime_task_id
    assert request.model_id == "admin-model"


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", [1, 2])
async def test_manager_reply_queues_same_session_and_rebuilds_member_profiles(
    group_scenario, monkeypatch, protocol: int
):
    s = group_scenario
    intent = s.execution.execution_intent
    intent["origin_context"]["dispatch_protocol_version"] = protocol
    s.execution.execution_payload = json.dumps(intent)
    s.db.commit()
    request = comment(s, text="Execute pwd")

    first = await execute_comment(s.db, user_id=s.member.id, request=request)
    second = await execute_comment(s.db, user_id=s.member.id, request=request)

    assert first[0].message_id == second[0].message_id
    queued = s.db.get(LoopItemExecution, first[0].metadata["execution_id"])
    assert queued.id != s.execution.id
    assert queued.status == "queued"
    assert queued.runtime_task_id == "original-session-manager-initial"
    assert queued.executor_owner_user_id == s.owner.id
    assert queued.assigner_user_id == s.member.id
    assert queued.assignment_pending
    assert queued.runtime_request == {}
    assert loop_item_execution_service.prepare_queued_assignments(s.db) == 1
    s.db.refresh(queued)
    assert queued.status == "queued"
    assert not queued.assignment_pending
    assert queued.runtime_request["newSession"] is False
    assert queued.runtime_request["origin"]["dispatchRole"] == "manager"
    assert queued.runtime_request["origin"]["executionId"] == queued.id
    assert (
        queued.runtime_origin_context["collaboration_dispatch_execution_id"]
        == s.execution.id
    )
    assert first[0].metadata["dispatch_id"] == "group-dispatch-1"
    s.rpc.assert_not_called()

    profiles = [{"memberIds": [s.agent.id], "runtimePayload": {"runtime": "codex"}}]
    compiler = MagicMock(return_value=profiles)
    monkeypatch.setattr(
        loop_item_execution_service, "_collaboration_member_runtime_profiles", compiler
    )

    payload = loop_item_execution_service.build_executor_runtime_payload(
        s.db,
        execution=queued,
        execution_target_id="admin-cloud",
        executor_device_id="admin-cloud",
    )

    assert payload["runtimeAction"] == "send"
    assert payload["clientUserMessageId"] == request.trigger_message_id
    assert (
        payload["executionRequest"]["client_user_message_id"]
        == request.trigger_message_id
    )
    assert (
        payload["runtimeHandle"]["collaborationDispatchTaskId"]
        == s.execution.runtime_task_id
    )
    if protocol == 2:
        assert payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"] == []
        compiler.assert_not_called()
    else:
        assert (
            payload["runtimeHandle"]["collaborationMemberRuntimeProfiles"] == profiles
        )
        assert compiler.call_args.kwargs["execution"].id == queued.id


@pytest.mark.asyncio
async def test_member_reply_without_execution_or_binding_queues_original_session(
    member_scenario,
):
    s = member_scenario
    assert s.db.query(LoopItemTaskBinding).count() == 0
    request = comment(s, text="Inspect CPU usage")

    result = await execute_comment(s.db, user_id=s.member.id, request=request)

    queued = s.db.get(LoopItemExecution, result[0].metadata["execution_id"])
    assert queued.agent_id == s.member_agent.id
    assert queued.executor_owner_user_id == s.owner.id
    assert queued.runtime_task_id == s.root.runtime_task_id
    assert queued.assignment_pending
    assert queued.runtime_request == {}
    assert loop_item_execution_service.prepare_queued_assignments(s.db) == 1
    s.db.refresh(queued)
    assert queued.status == "queued"
    assert not queued.assignment_pending
    assert queued.runtime_request["newSession"] is False
    assert queued.runtime_request["modelId"] == "member-model"
    assert queued.runtime_request["origin"]["dispatchRole"] == "member"
    assert queued.runtime_request["origin"]["coordinationRoundId"] == "round-1"
    assert (
        queued.runtime_origin_context["collaboration_dispatch_execution_id"]
        == s.execution.id
    )
    assert result[0].metadata["dispatch_id"] == "group-dispatch-1"
    s.rpc.assert_not_called()

    summary = "The CPU and time-window findings were posted in both discussions."
    projection = (
        s.db.query(ProjectChatMessage).filter_by(message_id=result[0].message_id).one()
    )
    projection.content = summary
    s.db.commit()
    published = publish_collaboration_reply(
        s.db,
        user_id=s.owner.id,
        project_id=str(s.project.id),
        item_id=s.issue.id,
        body=summary,
        identity=CollaborationPublicReply(
            dispatch_id="group-dispatch-1",
            device_id="admin-native",
            task_id=s.root.runtime_task_id,
            message_id="combined-follow-up",
            execution_trigger_comment_id=request.trigger_message_id,
        ),
    )
    assert published.reply_to_message_id is None
    rows = list_issue_comments(
        s.db, user_id=s.owner.id, project_id=str(s.project.id), item_id=s.issue.id
    )
    assert [row["id"] for row in rows if row["body"] == summary] == [
        published.message_id
    ]


@pytest.mark.parametrize("field", ["agent_id", "runtime_task_id", "runtime_device_id"])
def test_member_reply_rejects_a_session_outside_its_assignment(member_scenario, field):
    s = member_scenario
    setattr(s.root, field, "unrelated-identity")

    with pytest.raises(HTTPException) as error:
        _execution(s.db, comment(s), s.root)

    assert error.value.status_code == 409


def test_historical_member_transcript_uses_assignment_without_model_compilation(
    member_scenario,
):
    s = member_scenario
    s.issue.metadata_json = {}

    owner, address = resolve_project_transcript(
        s.db,
        s.member.id,
        RuntimeTranscriptRequest(
            deviceId=s.root.runtime_device_id,
            taskId=s.root.runtime_task_id,
            projectSession={"projectId": str(s.project.id), "issueId": s.issue.id},
        ),
    )

    assert owner == s.owner.id
    assert address.local_task_id == s.root.runtime_task_id
    s.compiler.assert_not_called()
    s.rpc.assert_not_called()


def test_member_activity_binds_its_session_after_the_issue_is_reassigned(
    member_scenario,
):
    s = member_scenario
    s.issue.metadata_json = {}

    message, changed = project_collaboration_member_activity(
        s.db,
        project_id=s.project.id,
        values=LoopItemExecutionAssignmentStatus(
            loop_item_id=s.issue.id,
            dispatch_id="group-dispatch-1",
            round_id="round-1",
            assignment_id="assignment-1",
            runtime_device_id=s.root.runtime_device_id,
            runtime_task_id=s.root.runtime_task_id,
            status="completed",
            result="CPU evidence collected",
        ),
    )

    binding = s.db.query(LoopItemTaskBinding).one()
    assert changed
    assert binding.task_user_id == s.owner.id
    assert binding.task_id == message.runtime_task_id == s.root.runtime_task_id
    assert binding.device_id == message.runtime_device_id == s.root.runtime_device_id
    assert message.metadata_json["task_binding_id"] == str(binding.id)
    assert binding.metadata_json["dispatch_id"] == "group-dispatch-1"
    assert binding.metadata_json["dispatch_round_id"] == "round-1"
    assert binding.metadata_json["assignment_id"] == "assignment-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("human_owner", [False, True])
async def test_member_reply_uses_upstream_session_after_round_owner_handoff(
    member_scenario, human_owner
):
    s = member_scenario
    assignment = (
        {
            "assignee_type": "human",
            "human_user_id": s.member.id,
            "human_user_name": s.member.user_name,
        }
        if human_owner
        else {
            "assignee_type": "agent",
            "agent_id": s.member_agent.id,
            "agent_name": s.member_agent.name,
        }
    )
    assign_round_owner(s.db, item=s.issue, assignments=[assignment], user_id=s.owner.id)
    s.db.commit()

    rows = await execute_comment(
        s.db, user_id=s.member.id, request=comment(s, text="Check memory")
    )

    queued = s.db.get(LoopItemExecution, rows[0].metadata["execution_id"])
    assert queued.runtime_task_id == s.root.runtime_task_id
    assert queued.executor_owner_user_id == s.owner.id
    assert queued.assignment_pending
    assert queued.runtime_request == {}
    assert loop_item_execution_service.prepare_queued_assignments(s.db) == 1
    s.db.refresh(queued)
    assert queued.status == "queued"
    assert not queued.assignment_pending
    assert queued.runtime_request["newSession"] is False
    assert queued.runtime_request["modelId"] == "member-model"
    assert queued.runtime_request["origin"]["assignmentId"] == "assignment-1"


def test_signed_off_member_still_requires_current_assignment_to_comment(
    member_scenario,
):
    from app.services.collaboration_revocation import execution_permission
    from app.services.issue_coordination import coordination_activity

    s = member_scenario
    member = s.execution
    context = {
        **member.runtime_origin_context,
        "dispatch_protocol_version": 2,
        "dispatch_role": "member",
    }
    member.agent_id = s.member_agent.id
    member.execution_payload = json.dumps(
        {**member.execution_intent, "origin_context": context}
    )
    root = coordination_activity(
        s.db, s.issue, context["dispatch_id"], context["collaboration_group"]
    )
    root.status = "completed"
    s.db.flush()
    assert execution_permission(s.db, member, for_comment=True).allowed
    assert not execution_permission(s.db, member).allowed
    intent = member.execution_intent
    context.update(
        comment_trigger_message_id="follow-up", comment_continue_task_id="recorded-task"
    )
    for target, expected in [("other-task", False), ("recorded-task", True)]:
        member.execution_payload = json.dumps(
            {
                **intent,
                "origin_context": context,
                "runtime_request": {
                    "taskId": target,
                    "newSession": False,
                    "origin": {"type": "board_comment"},
                },
            }
        )
        assert execution_permission(s.db, member).allowed == expected

    s.issue.metadata_json = {
        **s.issue.metadata_json,
        "collaboration_group_assignment_key": "replacement",
    }
    assert not execution_permission(s.db, member, for_comment=True).allowed
