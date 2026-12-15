# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Human assignment cards keep Issue context and personal-task actions."""

from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.orm import Session

from app.models.delivery import CloudProject, LoopItem, LoopNode
from app.models.user import User
from app.models.wework_notification import WeworkNotification
from app.services import collaboration_human_assignments
from app.services.channels.dingtalk.notification_card import card_param_map
from app.services.channels.dingtalk.sender import DingTalkRobotSender
from app.services.notification_copy import NotificationTarget, push_copy
from app.services.project_chat import stand_in_events


@pytest.fixture
def capture_notification(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    create = MagicMock()
    monkeypatch.setattr(collaboration_human_assignments, "create_notification", create)
    monkeypatch.setattr(
        DingTalkRobotSender,
        "send_card",
        AsyncMock(side_effect=AssertionError("Unit tests must not deliver IM cards")),
    )
    return create


def _db(*users: User) -> MagicMock:
    db = MagicMock(spec=Session)
    db.query.return_value.filter.return_value.first.return_value = None
    by_id = {user.id: user for user in users}
    db.get.side_effect = lambda model, key: by_id.get(key)
    return db


def _project() -> CloudProject:
    return CloudProject(
        id="24",
        project_key="2026TEST",
        name="发布看板",
        metadata_json={
            "board_config": {"statuses": [{"id": "in_review", "name": "待人工验收"}]}
        },
    )


def _issue() -> LoopItem:
    return LoopItem(
        id="2026TEST-12",
        name="",
        title="修复通知卡片",
        description="检查任务信息是否完整。",
        status="in_review",
        assignee_user_id=1,
    )


def _card(create: MagicMock) -> dict[str, str]:
    create.assert_called_once()
    notification = create.call_args.kwargs
    return card_param_map(
        push=push_copy(
            kind=notification["kind"],
            title=notification["title"],
            body=notification["body"],
            payload=notification["payload"],
        ),
        card_template_id="custom-assignment-template",
    )


@pytest.mark.parametrize(
    ("description", "detail"),
    [
        ("pr: https://example.org/pr/1", "pr: https://example.org/pr/1"),
        ("测" * 241, "测" * 239 + "…"),
        ("  ", ""),
    ],
)
def test_direct_assignment_card_names_the_issue_and_pending_assignee(
    capture_notification: MagicMock,
    description: str,
    detail: str,
) -> None:
    previous_assignee = User(id=1, user_name="旧负责人")
    human = User(id=2, user_name="新负责人")
    actor = User(id=3, user_name="项目经理")
    issue = _issue()
    issue.description = description

    collaboration_human_assignments.notify_direct_human_assignment(
        _db(previous_assignee, human, actor),
        project=_project(),
        issue=issue,
        human=human,
        actor_user_id=3,
        assignment_id="direct-assignment-1",
    )

    card = _card(capture_notification)
    assert card["kindLabel"] == "任务分配"
    assert card["headline"] == "项目经理 将任务分配给你"
    assert card["itemTitle"] == "修复通知卡片"
    assert card["itemKey"] == "2026TEST-12"
    assert card["metaLine"] == "发布看板 · 待人工验收 · 负责人：新负责人"
    assert card["detail"] == detail
    assert card["showDetail"] == ("true" if detail else "false")
    assert issue.assignee_user_id == previous_assignee.id
    payload = capture_notification.call_args.kwargs["payload"]
    assert payload["action"] == "open_issue"
    assert payload["actorName"] == "项目经理"


def test_collaboration_dispatch_keeps_personal_task_actions_and_issue_context(
    capture_notification: MagicMock,
) -> None:
    human = User(id=2, user_name="新负责人")
    actor = User(id=3, user_name="项目经理")
    instructions = "只检查卡片元数据。\n将检查结果回复到协作轮次。"

    collaboration_human_assignments.notify_collaboration_human_assignment(
        _db(human, actor),
        project=_project(),
        issue=_issue(),
        human=human,
        actor_user_id=3,
        actor_name="项目经理",
        human_assignment_id="human-work-1",
        dispatch_id="dispatch-1",
        round_id="round-2",
        assignment_id="member-assignment-3",
        task_title="验收本轮通知展示",
        instructions=instructions,
        workflow_stage_id="review-stage",
    )

    card = _card(capture_notification)
    assert card["headline"] == "项目经理 将任务分配给你"
    assert card["itemTitle"] == "验收本轮通知展示"
    assert card["itemKey"] == "2026TEST-12"
    assert card["metaLine"] == "发布看板 · 待人工验收 · 负责人：新负责人"
    notification = capture_notification.call_args.kwargs
    assert notification["user_id"] == human.id
    assert notification["actor_user_id"] == 3
    expected_actions = {
        "action": "create_personal_task",
        "projectId": "24",
        "itemId": "2026TEST-12",
        "issueId": "2026TEST-12",
        "dispatchTaskId": "human-work-1",
        "humanAssignmentId": "human-work-1",
        "dispatchId": "dispatch-1",
        "roundId": "round-2",
        "assignmentId": "member-assignment-3",
        "taskTitle": "验收本轮通知展示",
        "instructions": instructions,
        "workflowStageId": "review-stage",
        "idempotencyKey": "human-assignment:human-work-1",
    }
    payload = notification["payload"]
    assert {key: payload[key] for key in expected_actions} == expected_actions


def test_external_assignment_card_uses_the_provider_target_not_the_sparse_index(
    capture_notification: MagicMock,
) -> None:
    human = User(id=2, user_name="新负责人")
    actor = User(id=3, user_name="项目经理")
    project = CloudProject(id="24", name="代码托管看板")
    index = LoopItem(id="123EXT-42", cloud_project_id="24")
    target = NotificationTarget(
        project_id="24",
        project_name="代码托管看板",
        item_id="123EXT-42",
        item_key="123EXT-42",
        item_title="远端 Issue 的标题",
        item_status="等待确认",
        assignee_name="旧负责人",
    )
    db = _db(human, actor)

    collaboration_human_assignments.notify_direct_human_assignment(
        db,
        project=project,
        issue=index,
        human=human,
        actor_user_id=3,
        assignment_id="external-assignment-1",
        task_title="处理远端任务",
        instructions="确认远端 Issue 的验收结果。",
        notification_target=target,
    )

    card = _card(capture_notification)
    assert card["kindLabel"] == "任务分配"
    assert card["headline"] == "项目经理 将任务分配给你"
    assert card["itemTitle"] == "处理远端任务"
    assert card["detail"] == "确认远端 Issue 的验收结果。"
    assert card["itemKey"] == "123EXT-42"
    assert card["metaLine"] == "代码托管看板 · 等待确认 · 负责人：新负责人"
    # The explicit target replaces board context lookup, not the wakeup's node lock.
    assert [call.args[0] for call in db.get.call_args_list] == [User, LoopNode]
    assert db.get.call_args_list[1].args[1] == index.id
    assert index.title is None
    assert index.status is None


def test_assignment_notice_deduplicates_only_exact_id_for_recipient(
    test_db: Session,
    monkeypatch: pytest.MonkeyPatch,
    capture_notification: MagicMock,
) -> None:
    wakeup = MagicMock()
    monkeypatch.setattr(stand_in_events, "enqueue_issue_wakeup", wakeup)
    project, issue = _project(), _issue()
    human = User(id=2, user_name="assignee")
    assignment_id = "direct-assignment-1"
    human_id = collaboration_human_assignments.direct_human_assignment_id(
        issue_id=issue.id, assignment_id=assignment_id
    )
    target = NotificationTarget(
        project_id=project.id,
        project_name=project.name,
        item_id=issue.id,
        item_title=issue.title,
    )

    def notify() -> None:
        collaboration_human_assignments.notify_direct_human_assignment(
            test_db,
            project=project,
            issue=issue,
            human=human,
            actor_user_id=3,
            assignment_id=assignment_id,
            notification_target=target,
        )

    for notice_id, user_id, value in (
        ("different-recipient", 4, human_id),
        ("different-case", human.id, human_id.upper()),
        ("missing-assignment-id", human.id, None),
    ):
        test_db.add(
            WeworkNotification(
                id=notice_id,
                user_id=user_id,
                kind="issue_dispatch_assignment",
                body="",
                payload={"humanAssignmentId": value} if value is not None else {},
            )
        )
    test_db.flush()
    notify()
    capture_notification.assert_called_once()

    test_db.add(
        WeworkNotification(
            id="exact-assignment",
            user_id=human.id,
            kind="issue_dispatch_assignment",
            body="",
            payload={"humanAssignmentId": human_id},
        )
    )
    test_db.flush()
    notify()
    capture_notification.assert_called_once()
    assert wakeup.call_count == 2
