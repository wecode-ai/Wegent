"""Public replies retain message identity and current Issue authority."""

import uuid
from datetime import datetime
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from app.models.delivery import (
    LoopItem,
    LoopItemTaskBinding,
    StandInCommentEvent,
    StandInIssueEvent,
)
from app.models.kind import Kind
from app.models.project_chat_message import ProjectChatMessage
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.models.wework_notification import WeworkNotification
from app.schemas.delivery import LoopItemTaskBind, LoopItemUpdate
from app.schemas.issue_activity_comment import (
    AssistantPublicationSource,
    AutomationPublicationSource,
    StandInPublicReply,
)
from app.schemas.project_chat import LoopItemAssign, ProjectChatMention, ProjectChatSend
from app.services.collaboration_human_assignments import human_task_bindings
from app.services.loop_item_unread import (
    content_revision,
    initialize_content_revision,
    is_unread,
)
from app.services.loop_items.service import loop_item_service
from app.services.project_chat.issue_comments import add_issue_comment
from app.services.project_chat.message_provenance import shared_project_chat_message
from app.services.project_chat.service import project_chat_service
from app.services.project_chat.stand_in_replies import (
    _dispatch_endpoint_belongs_to,
    publish_stand_in_reply,
)
from tests.mcp_server.test_wework_space import _project


@pytest.fixture
def scope(test_db, test_user, monkeypatch):
    monkeypatch.setattr("app.core.async_utils.schedule_async_task", MagicMock())
    project = _project(test_db, test_user, provider="local")
    issue = LoopItem(
        id=f"{project.project_key}-1",
        cloud_project_id=project.id,
        title="Shared stand-in room",
        created_by_user_id=test_user.id,
        status="pending",
        priority="none",
    )
    device = Kind(
        kind="Device",
        name=f"stand-in-{uuid.uuid4().hex}",
        namespace="default",
        user_id=test_user.id,
        is_active=True,
        json={"spec": {"deviceType": "local"}},
    )
    test_db.add_all([issue, device])
    test_db.flush()
    binding = LoopItemTaskBinding(
        cloud_project_id=project.id,
        loop_item_id=issue.id,
        task_user_id=test_user.id,
        device_id=device.name,
        task_id="issue-conversation",
        linked_by_user_id=test_user.id,
    )
    test_db.add(binding)
    test_db.commit()
    trigger = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            client_message_id="mention",
            project_id=str(project.id),
            task_id=issue.id,
            content="Please investigate",
            mentions=[
                ProjectChatMention(type="user", id=str(test_user.id), label="Owner")
            ],
        ),
    ).message
    identity = StandInPublicReply(
        device_id=device.name,
        task_id=binding.task_id,
        role_id="review",
        role_name="Review stand-in",
        message_id="first",
        trigger_comment_id=trigger.message_id,
    )
    return project, issue, binding, device, identity


def publish(db, user, scope, identity=None, text="Received"):
    project, issue, _, _, default = scope
    return publish_stand_in_reply(
        db,
        user_id=user.id,
        project_id=str(project.id),
        item_id=issue.id,
        body=text,
        identity=identity or default,
    )


def bind_current_dispatch(db, user, scope):
    project, issue, binding, _, identity = scope
    assigned = loop_item_service.assign(
        db,
        project_id=project.id,
        item_id=issue.id,
        user_id=user.id,
        values=LoopItemAssign(
            version=issue.version, assignee_type="user", assignee_id=str(user.id)
        ),
    )
    current = human_task_bindings(db, [assigned], user.id, projects=[project])[issue.id]
    binding.metadata_json = {
        **(binding.metadata_json or {}),
        "human_assignment_id": current["humanAssignmentId"],
    }
    db.commit()
    return identity.model_copy(
        update={"human_assignment_id": current["humanAssignmentId"]}
    )


def test_tool_generated_comments_keep_source_without_human_confirmation(
    test_db, test_user, scope
):
    project, issue, _, _, identity = scope
    initial_status = issue.status
    source = AssistantPublicationSource(
        device_id=identity.device_id,
        task_id=identity.task_id,
        requires_confirmation=True,
    )
    request = ProjectChatSend(
        client_message_id=str(uuid.uuid4()),
        project_id=str(project.id),
        task_id=issue.id,
        content="Tool generated result",
    )
    result = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=request,
        assistant_source=source,
    ).message
    assert result.generation_source == "ai"
    assert result.publication_source == "ai"
    assert result.confirmation_state == "pending"
    assert result.runtime_address == {
        "deviceId": identity.device_id,
        "taskId": identity.task_id,
    }
    stored = (
        test_db.query(ProjectChatMessage).filter_by(message_id=result.message_id).one()
    )
    assert stored.metadata_json["assistant_publication"]["verified"] is False
    assert issue.status == initial_status
    with pytest.raises(HTTPException) as error:
        project_chat_service.send(
            test_db,
            user_id=test_user.id,
            user_name=test_user.user_name,
            request=request,
            assistant_source=source.model_copy(update={"requires_confirmation": False}),
        )
    assert error.value.status_code == 409


def test_unbound_automation_publication_is_ai_without_issue_binding_authority(
    test_db, test_user, scope
):
    project, issue, _, device, identity = scope
    source = AutomationPublicationSource(
        device_id=device.name, task_id="different-private-conversation"
    )
    key = str(uuid.uuid4())

    def post(body="Cross-Issue assistant feedback", **kwargs):
        return add_issue_comment(
            test_db,
            user_id=test_user.id,
            user_name=test_user.user_name,
            project_id=str(project.id),
            item_id=issue.id,
            body=body,
            **kwargs,
        )

    automated = post(client_message_id=key, automation_source=source)
    assert automated["generation_source"] == "ai"
    assert automated["publication_source"] == "ai"
    assert automated["confirmation_state"] == "pending"
    assert automated["trace_ref"] is None
    stored = (
        test_db.query(ProjectChatMessage).filter_by(message_id=automated["id"]).one()
    )
    assert "assistant_publication" not in stored.metadata_json
    assert stored.metadata_json["automation_publication"] == {
        "device_owned": True,
        "owner_user_id": test_user.id,
        "device_record_id": device.id,
        "device_id": device.name,
        "task_id": source.task_id,
    }
    shared = shared_project_chat_message(
        project_chat_service.to_view(stored, db=test_db).model_dump(by_alias=True)
    )
    assert "automation_publication" not in shared["metadata"]
    assert shared["runtimeAddress"] is None
    assert (
        post(client_message_id=key, automation_source=source)["id"] == automated["id"]
    )

    def depth(comment_id):
        events = (
            test_db.query(StandInCommentEvent)
            .filter(
                StandInCommentEvent.metadata_json["commentId"].as_string() == comment_id
            )
            .all()
        )
        assert len(events) == 2
        return {row.metadata_json["automationDepth"] for row in events}

    assert depth(automated["id"]) == {1}
    confirmed = post(
        assistant_source=AssistantPublicationSource(
            device_id=identity.device_id,
            task_id=identity.task_id,
            requires_confirmation=False,
        )
    )
    assert confirmed["generation_source"] == "ai"
    assert confirmed["publication_source"] == "human"
    assert depth(confirmed["id"]) == {1}
    automated_next = post(automation_source=source)
    assert depth(automated_next["id"]) == {2}
    genuine = post(body="Actual human review")
    assert depth(genuine["id"]) == {0}

    with pytest.raises(HTTPException) as conflicting:
        post(
            client_message_id=key,
            automation_source=source.model_copy(update={"task_id": "other-task"}),
        )
    assert conflicting.value.status_code == 409
    test_db.rollback()
    with pytest.raises(HTTPException) as unavailable:
        post(
            automation_source=source.model_copy(update={"device_id": "missing-device"})
        )
    assert unavailable.value.status_code == 403
    test_db.rollback()
    with pytest.raises(HTTPException) as conflict:
        post(
            automation_source=source,
            assistant_source=AssistantPublicationSource(
                device_id=identity.device_id, task_id=identity.task_id
            ),
        )
    assert conflict.value.status_code == 422


def test_public_messages_are_separate_and_redelivery_is_idempotent(
    test_db, test_user, scope
):
    first = publish(test_db, test_user, scope)
    assert publish(test_db, test_user, scope).message_id == first.message_id
    identity = scope[-1].model_copy(update={"message_id": "result"})
    result = publish(test_db, test_user, scope, identity, "Verified result")
    assert first.message_id != result.message_id
    assert first.sender["type"] == "agent"
    assert first.sender["name"] == "Review stand-in"
    assert (
        first.runtime_address is None
    ), "Publication must not expose a private transcript"
    assert first.metadata["execution_dispatch"] == "comment_only"
    assert first.metadata["member_assistant_result"]["status"] == "completed"
    assert first.metadata["member_assistant_result"]["summary"] == first.content
    row = test_db.query(ProjectChatMessage).filter_by(message_id=first.message_id).one()
    owner = project_chat_service.to_shared_view(
        row, db=test_db, viewer_user_id=test_user.id
    )
    observer = project_chat_service.to_shared_view(
        row, db=test_db, viewer_user_id=test_user.id + 1
    )
    assert owner.runtime_address == {
        "deviceId": scope[2].device_id,
        "taskId": scope[2].task_id,
    }
    assert owner.trace_ref and owner.trace_state == "available"
    assert observer.runtime_address is None
    assert observer.trace_ref == owner.trace_ref
    assert observer.trace_state == "restricted"
    assert "stand_in" not in observer.metadata
    assert owner.generation_source == "ai"
    assert owner.confirmation_state == "pending"
    assert result.sequence_number > first.sequence_number
    assert test_db.query(ProjectChatMessage).filter_by(sender_type="agent").count() == 2
    with pytest.raises(HTTPException) as error:
        publish(test_db, test_user, scope, text="Changed content")
    assert error.value.status_code == 409


def test_public_reply_advances_issue_unread_once_without_marking_its_owner_read(
    test_db, test_user, scope
):
    issue = scope[1]
    issue.metadata_json = initialize_content_revision(issue.metadata_json, test_user.id)
    test_db.commit()
    assert not is_unread(issue.metadata_json, test_user.id)
    before = content_revision(issue.metadata_json)
    first = publish(test_db, test_user, scope)
    test_db.refresh(issue)
    assert content_revision(issue.metadata_json) == before + 1
    assert is_unread(issue.metadata_json, test_user.id)
    version = issue.version
    assert publish(test_db, test_user, scope).message_id == first.message_id
    test_db.refresh(issue)
    assert content_revision(issue.metadata_json) == before + 1
    assert issue.version == version


@pytest.mark.parametrize(
    ("automatic", "risk_level", "expected_status", "published"),
    [
        (True, "low", "completed", True),
        (False, "low", "in_review", False),
        (True, "high", "in_review", False),
    ],
)
def test_dispatched_reply_follows_the_member_autonomy_policy(
    test_db, test_user, scope, automatic, risk_level, expected_status, published
):
    identity = bind_current_dispatch(test_db, test_user, scope)
    issue = scope[1]
    issue.metadata_json = {
        "assistant_dispatch_role": "member",
        "assistant_endpoint_ref": f"local_wework:{test_user.id}:review",
        "risk_level": risk_level,
        "awaiting_public_summary": True,
        "publish_policy": "summary_only",
        "assistant_autonomy_policy": {
            "automatic": automatic,
            "ask_before_act": False,
            "risk_ceiling": "low",
        },
    }
    test_db.commit()
    result = publish(
        test_db,
        test_user,
        scope,
        identity.model_copy(update={"message_id": f"result-{automatic}-{risk_level}"}),
        "Verified summary",
    )
    test_db.refresh(issue)
    assert issue.status == expected_status
    assert result.generation_source == "ai"
    assert result.publication_source == "ai"
    assert result.confirmation_state == ("not_required" if published else "pending")
    if published:
        assert issue.metadata_json["completion_owner_user_id"] == test_user.id
        assert (
            issue.metadata_json["status_history"][-1]["completion_owner_user_id"]
            == test_user.id
        )


def test_dispatch_publication_requires_the_authorized_owner_and_role():
    metadata = {
        "assistant_owner_user_id": 7,
        "assistant_endpoint_ref": "local_wework:7:review",
    }
    assert _dispatch_endpoint_belongs_to(metadata, user_id=7, role_id="review")
    assert not _dispatch_endpoint_belongs_to(metadata, user_id=8, role_id="review")
    assert not _dispatch_endpoint_belongs_to(metadata, user_id=7, role_id="other")
    metadata["assistant_endpoint_ref"] = "wegent_agent:7:agent-1:review"
    assert _dispatch_endpoint_belongs_to(metadata, user_id=7, role_id="review")


@pytest.mark.parametrize("stale_source", ["reply", "binding"])
def test_old_conversation_cannot_complete_a_new_assignment(
    test_db, test_user, scope, stale_source
):
    identity = bind_current_dispatch(test_db, test_user, scope)
    _, issue, binding, _, _ = scope
    issue.metadata_json = {
        "assistant_dispatch_role": "member",
        "assistant_endpoint_ref": f"local_wework:{test_user.id}:review",
        "risk_level": "low",
        "awaiting_public_summary": True,
        "publish_policy": "summary_only",
        "assistant_autonomy_policy": {
            "automatic": True,
            "ask_before_act": False,
            "risk_ceiling": "low",
        },
    }
    if stale_source == "reply":
        identity = identity.model_copy(
            update={"human_assignment_id": "older-assignment"}
        )
    else:
        binding.metadata_json = {"human_assignment_id": "older-assignment"}
    test_db.commit()
    result = publish(
        test_db, test_user, scope, identity, "Previous conversation result"
    )
    test_db.refresh(issue)
    assert result.content == "Previous conversation result"
    assert result.confirmation_state == "pending"
    assert issue.status == "pending"
    assert issue.metadata_json["awaiting_public_summary"] is True
    assert "assistant_result_message_id" not in issue.metadata_json


@pytest.mark.parametrize("automatic", [True, False])
def test_dispatch_result_preserves_a_custom_board_status(
    test_db, test_user, scope, automatic
):
    identity = bind_current_dispatch(test_db, test_user, scope)
    project, issue, _, _, _ = scope
    project.metadata_json = {
        **(project.metadata_json or {}),
        "board_config": {"statuses": [{"id": "doing", "name": "Doing"}]},
    }
    issue.status = "doing"
    issue.metadata_json = {
        "assistant_dispatch_role": "member",
        "assistant_endpoint_ref": f"local_wework:{test_user.id}:review",
        "risk_level": "low",
        "awaiting_public_summary": True,
        "publish_policy": "summary_only",
        "assistant_autonomy_policy": {
            "automatic": automatic,
            "ask_before_act": not automatic,
            "risk_ceiling": "low",
        },
    }
    test_db.commit()
    result = publish(test_db, test_user, scope, identity, "Custom board result")
    test_db.refresh(issue)
    assert result.content == "Custom board result"
    assert issue.status == "doing"
    assert not issue.metadata_json.get("status_history")
    assert issue.completed_at is None


def test_late_dispatch_result_does_not_reopen_a_completed_issue(
    test_db, test_user, scope
):
    identity = bind_current_dispatch(test_db, test_user, scope)
    issue = scope[1]
    issue.metadata_json = {
        "assistant_dispatch_role": "member",
        "assistant_owner_user_id": test_user.id,
        "assistant_endpoint_ref": f"local_wework:{test_user.id}:review",
        "risk_level": "low",
        "awaiting_public_summary": True,
        "publish_policy": "summary_only",
        "assistant_autonomy_policy": {
            "automatic": True,
            "ask_before_act": False,
            "risk_ceiling": "low",
        },
    }
    test_db.commit()
    publish(
        test_db,
        test_user,
        scope,
        identity.model_copy(update={"message_id": "auto-result"}),
        "Automatic summary",
    )
    publish(
        test_db,
        test_user,
        scope,
        scope[-1].model_copy(update={"message_id": "late-result"}),
        "Late summary",
    )
    test_db.refresh(issue)
    assert issue.status == "completed"


def test_dispatch_result_does_not_override_a_user_review_state(
    test_db, test_user, scope
):
    issue = scope[1]
    issue.status = "in_review"
    issue.metadata_json = {
        "assistant_dispatch_role": "member",
        "assistant_owner_user_id": test_user.id,
        "assistant_endpoint_ref": f"local_wework:{test_user.id}:review",
        "awaiting_public_summary": True,
        "publish_policy": "summary_only",
        "assistant_autonomy_policy": {
            "automatic": False,
            "ask_before_act": True,
            "risk_ceiling": "low",
        },
    }
    test_db.commit()
    publish(
        test_db,
        test_user,
        scope,
        scope[-1].model_copy(update={"message_id": "review-state-result"}),
        "Result while reviewing",
    )
    test_db.refresh(issue)
    assert issue.status == "in_review"
    assert issue.metadata_json["awaiting_public_summary"] is True


def test_delayed_read_acknowledges_only_the_observed_public_content(
    test_db, test_user, scope, monkeypatch
):
    issue = scope[1]
    issue.metadata_json = initialize_content_revision(issue.metadata_json, test_user.id)
    test_db.commit()
    observed = content_revision(issue.metadata_json)
    publish(test_db, test_user, scope)
    notify_read = MagicMock(return_value=1)
    monkeypatch.setattr(
        "app.services.wework_notifications.mark_issue_notifications_read", notify_read
    )
    updated, notifications_marked_read = loop_item_service.mark_read(
        test_db,
        issue.id,
        test_user.id,
        activity_sequence=0,
        observed_content_revision=observed,
    )
    assert is_unread(updated.metadata_json, test_user.id)
    assert notifications_marked_read == 0
    notify_read.assert_not_called()
    current = content_revision(updated.metadata_json)
    updated, notifications_marked_read = loop_item_service.mark_read(
        test_db, issue.id, test_user.id, observed_content_revision=current
    )
    assert not is_unread(updated.metadata_json, test_user.id)
    assert notifications_marked_read == 1
    notify_read.assert_called_once()
    notify_read.reset_mock()
    updated, notifications_marked_read = loop_item_service.mark_read(
        test_db, issue.id, test_user.id, observed_content_revision=observed
    )
    assert updated.metadata_json["read_revisions"][str(test_user.id)] == current
    assert notifications_marked_read == 0
    notify_read.assert_not_called()


def test_future_read_revision_cannot_acknowledge_later_public_results(
    test_db, test_user, scope
):
    publish(test_db, test_user, scope)
    issue = scope[1]
    current = content_revision(issue.metadata_json)
    updated, _ = loop_item_service.mark_read(
        test_db, issue.id, test_user.id, observed_content_revision=current + 100
    )
    assert updated.metadata_json["read_revisions"][str(test_user.id)] == current
    publish(
        test_db,
        test_user,
        scope,
        identity=scope[-1].model_copy(update={"message_id": "later-result"}),
        text="Later",
    )
    test_db.refresh(issue)
    assert is_unread(issue.metadata_json, test_user.id)


@pytest.mark.parametrize(
    "field,value",
    [
        ("device_id", "foreign"),
        ("task_id", "foreign"),
    ],
)
def test_publication_rejects_foreign_or_missing_source_identity(
    test_db, test_user, scope, field, value
):
    with pytest.raises(HTTPException) as error:
        publish(test_db, test_user, scope, scope[-1].model_copy(update={field: value}))
    assert error.value.status_code == 409
    assert test_db.query(ProjectChatMessage).filter_by(sender_type="agent").count() == 0


def test_publication_continues_after_assignment_is_removed(
    test_db, test_user, scope, monkeypatch
):
    project, issue, _, _, identity = scope
    assigned = loop_item_service.assign(
        test_db,
        project_id=project.id,
        item_id=issue.id,
        user_id=test_user.id,
        values=LoopItemAssign(
            version=issue.version, assignee_type="user", assignee_id=str(test_user.id)
        ),
    )
    current = human_task_bindings(
        test_db, [assigned], test_user.id, projects=[project]
    )[issue.id]
    identity = identity.model_copy(
        update={
            "human_assignment_id": current["humanAssignmentId"],
            "trigger_comment_id": None,
        }
    )
    publish(test_db, test_user, scope, identity)
    loop_item_service.update(
        test_db,
        item_id=issue.id,
        user_id=test_user.id,
        values=LoopItemUpdate(version=issue.version, assignee_user_id=None),
    )

    def unexpected_assignment_lookup(*args, **kwargs):
        pytest.fail("An ordinary reply should not load the assignment history")

    monkeypatch.setattr(
        "app.services.project_chat.stand_in_replies.human_task_bindings",
        unexpected_assignment_lookup,
    )
    late = publish(
        test_db,
        test_user,
        scope,
        identity.model_copy(update={"message_id": "late"}),
    )
    assert late.content == "Received"
    assert test_db.query(ProjectChatMessage).filter_by(sender_type="agent").count() == 2


def test_revoked_device_binding_cannot_publish(test_db, test_user, scope):
    scope[3].is_active = False
    test_db.commit()
    with pytest.raises(HTTPException) as error:
        publish(test_db, test_user, scope)
    assert error.value.status_code == 409


def test_deleted_mention_does_not_disable_an_owned_conversation(
    test_db, test_user, scope
):
    trigger = (
        test_db.query(ProjectChatMessage)
        .filter_by(message_id=scope[-1].trigger_comment_id)
        .one()
    )
    trigger.deleted_at = datetime.now()
    test_db.commit()
    assert publish(test_db, test_user, scope).content == "Received"
    assert test_db.query(ProjectChatMessage).filter_by(sender_type="agent").count() == 1


def test_owned_conversation_needs_no_assignment_or_mention(test_db, test_user, scope):
    identity = scope[-1].model_copy(update={"trigger_comment_id": None})
    assert publish(test_db, test_user, scope, identity).content == "Received"


def test_publication_cannot_borrow_another_users_binding(
    test_db, test_user, test_admin_user, scope
):
    scope[2].task_user_id = test_admin_user.id
    test_db.commit()
    with pytest.raises(HTTPException) as error:
        publish(test_db, test_user, scope)
    assert error.value.status_code == 409
    assert test_db.query(ProjectChatMessage).filter_by(sender_type="agent").count() == 0


@pytest.mark.parametrize("role", ["Viewer", None])
def test_owned_conversation_still_requires_current_project_execution_access(
    test_db, scope, role
):
    project, _, binding, device, identity = scope
    member = User(
        user_name="conversation-member",
        password_hash="unused",
        email="conversation-member@example.com",
        is_active=True,
    )
    test_db.add(member)
    test_db.flush()
    grant = ResourceMember.create(
        resource_type="CloudProject",
        resource_id=int(project.id),
        entity_id=str(member.id),
        role="Developer",
        status="approved",
    )
    test_db.add(grant)
    device.user_id = member.id
    binding.task_user_id = member.id
    test_db.commit()
    assert publish(test_db, member, scope, identity).content == "Received"
    if role is None:
        test_db.delete(grant)
    else:
        grant.role = role
    test_db.commit()
    with pytest.raises(HTTPException) as error:
        publish(
            test_db,
            member,
            scope,
            identity.model_copy(update={"message_id": "after-revocation"}),
        )
    assert error.value.status_code in (403, 404)
    assert test_db.query(ProjectChatMessage).filter_by(sender_type="agent").count() == 1


def test_exact_message_lookup_is_independent_of_history_page_limit(
    test_db, test_user, scope
):
    from app.services.project_chat.issue_comments import list_issue_comments

    project, issue, _, _, _ = scope
    public = publish(test_db, test_user, scope)
    rows = list_issue_comments(
        test_db,
        user_id=test_user.id,
        project_id=str(project.id),
        item_id=issue.id,
        limit=1,
        message_id=public.message_id,
    )
    assert [row["id"] for row in rows] == [public.message_id]
    assert rows[0]["body"] == "Received"


def test_self_mention_has_a_durable_wakeup_but_no_human_reminder(
    test_db, test_user, scope
):
    events = test_db.query(StandInIssueEvent).filter_by(user_id=test_user.id).all()
    assert len(events) == 1
    assert events[0].metadata_json["commentId"] == scope[-1].trigger_comment_id
    assert (
        test_db.query(WeworkNotification).filter_by(user_id=test_user.id).count() == 0
    )


def test_issue_conversation_reservation_is_device_independent_and_idempotent(
    test_db, test_user, scope
):
    _, issue, binding, first_device, _ = scope
    second_device = Kind(
        kind="Device",
        name="second-stand-in-device",
        namespace="default",
        user_id=test_user.id,
        is_active=True,
        json={"spec": {"deviceType": "local"}},
    )
    test_db.add(second_device)
    test_db.commit()
    values = LoopItemTaskBind(
        device_id=first_device.name,
        task_id=binding.task_id,
        stand_in_conversation_id="review-issue-identity",
    )
    original = loop_item_service.bind_task(test_db, issue.id, values, test_user.id)
    assert (
        loop_item_service.bind_task(test_db, issue.id, values, test_user.id).id
        == original.id
    )
    for update in [{"device_id": second_device.name}, {"task_id": "different-task"}]:
        with pytest.raises(HTTPException) as error:
            loop_item_service.bind_task(
                test_db, issue.id, values.model_copy(update=update), test_user.id
            )
        assert error.value.status_code == 409
        test_db.rollback()
    assert (
        test_db.query(LoopItemTaskBinding).filter_by(loop_item_id=issue.id).count() == 1
    )


def test_issue_conversation_reservation_rejects_a_foreign_device(
    test_db, test_user, scope
):
    values = LoopItemTaskBind(
        device_id="foreign",
        task_id="new-task",
        stand_in_conversation_id="review-issue-identity",
    )
    with pytest.raises(HTTPException) as error:
        loop_item_service.bind_task(test_db, scope[1].id, values, test_user.id)
    assert error.value.status_code == 403


def test_issue_conversation_uses_registered_route_when_app_alias_is_ambiguous(
    test_db, test_user, scope
):
    from app.services.device.identity import record_route_id

    _, issue, binding, device, _ = scope
    alias = "electron-shared-installation"
    device.json = {
        "spec": {
            "deviceType": "app",
            "appDeviceId": alias,
            "runtimeInstanceId": "original-runtime",
        }
    }
    replacement = Kind(
        kind="Device",
        name=device.name,
        namespace="default",
        user_id=test_user.id,
        is_active=True,
        json={
            "spec": {
                "deviceType": "app",
                "appDeviceId": alias,
                "runtimeInstanceId": "replacement-runtime",
            }
        },
    )
    test_db.add(replacement)
    test_db.commit()
    values = LoopItemTaskBind(
        device_id=alias,
        task_id="replacement-task",
        stand_in_conversation_id="review-issue-identity",
    )
    with pytest.raises(HTTPException) as error:
        loop_item_service.bind_task(test_db, issue.id, values, test_user.id)
    assert error.value.status_code == 403
    assert error.value.detail == "Stand-in conversations require an active owned device"
    test_db.rollback()
    result = loop_item_service.bind_task(
        test_db,
        issue.id,
        values.model_copy(update={"device_id": record_route_id(replacement)}),
        test_user.id,
    )
    assert result.device_id == record_route_id(replacement)
    assert result.task_id == "replacement-task"
    assert binding.device_id == device.name


@pytest.mark.asyncio
async def test_reply_to_public_stand_in_message_continues_without_an_explicit_mention(
    test_db, test_user, scope
):
    from app.schemas.project_chat import ProjectChatCommentExecution
    from app.services.project_chat.comment_execution import execute_comment

    public = publish(test_db, test_user, scope)
    project, issue, _, _, _ = scope
    reply = project_chat_service.send(
        test_db,
        user_id=test_user.id,
        user_name=test_user.user_name,
        request=ProjectChatSend(
            client_message_id="reply",
            project_id=str(project.id),
            task_id=issue.id,
            content="Please explain the result",
            reply_to_message_id=public.message_id,
        ),
    ).message
    assert reply.metadata["stand_in_reply_to"]["role_id"] == "review"
    assert reply.metadata["execution_dispatch"] == "comment_only"
    assert (
        await execute_comment(
            test_db,
            user_id=test_user.id,
            request=ProjectChatCommentExecution(
                project_id=str(project.id),
                task_id=issue.id,
                trigger_message_id=reply.message_id,
            ),
        )
        == []
    )
    events = (
        test_db.query(StandInIssueEvent)
        .filter_by(user_id=test_user.id)
        .order_by(StandInIssueEvent.sort_order)
        .all()
    )
    assert len(events) == 2
    assert events[1].metadata_json["commentId"] == reply.message_id
    assert events[1].sort_order > events[0].sort_order
    assert (
        test_db.query(WeworkNotification).filter_by(user_id=test_user.id).count() == 0
    )
