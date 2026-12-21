"""Committed receipt projections retain independent results and current authority."""

import copy
import hashlib
import json
from datetime import datetime
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.endpoints.project_incoming_hooks import _event_view
from app.mcp_server.tools import wework_space
from app.mcp_server.tools.wework_space_batch import dispatch
from app.models.delivery import (
    LoopItem,
    LoopNode,
    ProjectAutomationRun,
    ProjectIncomingEvent,
    ProjectIncomingHook,
)
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.services.board_tools import writes
from app.services.project_automation_execution import AutomationRunNotRetryable
from app.services.project_automations import project_automation_processor
from app.services.project_event_wakeup import READY_EVENT_PREFIX
from app.services.project_incoming_hooks import project_incoming_hook_service
from tests.mcp_server.test_wework_space import (
    _creation_rule,
    _project,
    _SessionContext,
    _token,
)
from tests.mcp_server.test_wework_space_batch import add_items, board  # noqa: F401
from tests.services.test_external_loop_item_execution import _mock_issue


@pytest.mark.asyncio
@pytest.mark.usefixtures("fake_im_session_cache")
@pytest.mark.parametrize("source", ["wework", "local"])
async def test_mcp_creation_receipts_are_immutable_and_claimed_only_by_rust(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    project = _project(test_db, test_user, provider="local")
    rule = _creation_rule(project, test_user)
    rule.metadata_json["event_config"]["sources"] = [source]
    single_wakeup = AsyncMock()
    batch_wakeups: list[str] = []
    monkeypatch.setattr(
        "app.services.project_event_wakeup.notify_native_events", single_wakeup
    )
    monkeypatch.setattr(
        "app.services.board_tools.writes.notify_committed_events", batch_wakeups.extend
    )
    test_db.add(rule)
    test_db.commit()
    monkeypatch.setattr(wework_space, "SessionLocal", lambda: _SessionContext(test_db))
    token = _token(test_user)
    single = {"title": "Unlabelled", "request_id": "one"}
    batch = {
        "operation_key": "create-feedback",
        "items": [
            {
                "request_id": "classified",
                "space": {"project_store": "backend", "space_id": str(project.id)},
                "item": {
                    "title": "Classified",
                    "tags": [
                        "feedback:area:assistant",
                        "feedback:symptom:failed",
                        "feedback:evidence:steps",
                    ],
                },
            }
        ],
    }
    created = await wework_space.create_board_item(token, single, str(project.id))
    result = dispatch("batch_create_board_items", token, batch)
    assert result["counts"]["succeeded"] == 1, result
    receipts = test_db.query(ProjectIncomingEvent).all()
    assert len(receipts) == 2
    tags = {
        created["id"]: [],
        result["results"][0]["target"]["item_id"]: batch["items"][0]["item"]["tags"],
    }
    for receipt in receipts:
        metadata = receipt.metadata_json
        payload = metadata["payload"]
        assert metadata["automation_id"] == rule.id
        assert metadata["feedback_handoff_revision"] == "original"
        assert payload["tags"] == tags[payload["id"]]
        assert payload["cloud_project_id"] == str(project.id)
        assert (
            payload["created_by_user_id"] == metadata["actor_user_id"] == test_user.id
        )
        identity = json.dumps(
            ["task.created", receipt.parent_id, payload["id"]], separators=(",", ":")
        )
        assert receipt.public_id == hashlib.sha256(identity.encode()).hexdigest()[:36]
        assert (
            await project_incoming_hook_service.process_event(test_db, receipt.id) == 0
        )
    assert await project_incoming_hook_service.check_pending(test_db) == 0
    # A rolling upgrade can leave a consumer that claims every received
    # event. Keep it out of that queue while preserving the public API.
    assert all(receipt.status == "queued" for receipt in receipts)
    assert all(_event_view(receipt).status == "received" for receipt in receipts)
    assert test_db.query(ProjectAutomationRun).count() == 0

    grant = {**rule.metadata_json["feedback_handoff_grant"], "revision": "edited"}
    rule.metadata_json = {**rule.metadata_json, "feedback_handoff_grant": grant}
    test_db.commit()
    await wework_space.create_board_item(token, single, str(project.id))
    assert dispatch("batch_create_board_items", token, batch) == result
    assert test_db.query(ProjectIncomingEvent).count() == 2
    by_issue = {row.metadata_json["payload"]["id"]: row.id for row in receipts}
    single_wakeup.assert_awaited_once_with([by_issue[created["id"]]])
    assert batch_wakeups == [by_issue[result["results"][0]["target"]["item_id"]]]
    assert all(
        receipt.metadata_json["feedback_handoff_revision"] == "original"
        for receipt in receipts
    )


@pytest.mark.asyncio
async def test_feedback_retry_requires_the_original_receipt_and_grant(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services.board_tools.creation import create_native_issue

    project = _project(test_db, test_user, provider="local")
    rule = _creation_rule(project, test_user)
    test_db.add(rule)
    test_db.commit()
    issue, receipt = create_native_issue(test_db, project, test_user, {"title": "Bug"})
    assert receipt is not None
    run = ProjectAutomationRun(
        public_id=hashlib.sha256(
            f"automation-event:{receipt.public_id}:{rule.id}".encode()
        ).hexdigest()[:36],
        cloud_project_id=project.id,
        parent_id=rule.id,
        task_id=issue["id"],
        status="failed",
        metadata_json={
            "trigger": "event",
            "task_origin": "existing_issue",
            "execution_target": {"kind": "existing_issue", "task_id": issue["id"]},
            "feedback_handoff_status": "unclassified",
            "event": {
                "type": "task.created",
                "source": "wework",
                "event_id": receipt.public_id,
                "subscription_id": receipt.parent_id,
                "subject_type": "task",
                "subject_id": issue["id"],
                "actor_user_id": test_user.id,
                "payload": issue,
            },
        },
    )
    test_db.add(run)
    test_db.flush()
    receipt.status = "processed"
    receipt.metadata_json = {
        **receipt.metadata_json,
        "reason": "unclassified",
        "matched_runs": [run.id],
    }
    test_db.commit()
    notify = AsyncMock()
    monkeypatch.setattr(
        "app.services.project_automation_execution.notify_native_events", notify
    )
    grant = rule.metadata_json["feedback_handoff_grant"]
    rule.metadata_json = {
        **rule.metadata_json,
        "feedback_handoff_grant": {**grant, "revision": "revoked"},
    }
    test_db.flush()
    with pytest.raises(AutomationRunNotRetryable):
        await project_automation_processor.retry(
            test_db, run_id=run.id, requested_by_user_id=test_user.id
        )
    assert receipt.status == "processed" and run.status == "failed"
    notify.assert_not_awaited()
    test_db.rollback()

    await project_automation_processor.retry(
        test_db, run_id=run.id, requested_by_user_id=test_user.id
    )
    assert receipt.status == "queued" and run.status == "pending"
    assert _event_view(receipt).status == "received"
    assert receipt.metadata_json["feedback_retry"] == {
        "run_id": run.id,
        "rule_id": rule.id,
        "version": run.version,
    }
    assert receipt.metadata_json["feedback_handoff_revision"] == "original"
    assert await project_incoming_hook_service.check_pending(test_db) == 0
    assert test_db.query(ProjectAutomationRun).count() == 1
    notify.assert_awaited_once_with([receipt.id])


@pytest.mark.usefixtures("fake_im_session_cache")
async def test_feedback_grant_stays_on_the_selected_live_subscription(
    board, test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    project, token, space = board
    first, second = [
        ProjectIncomingHook(
            id=name,
            cloud_project_id=project.id,
            created_by_user_id=test_user.id,
            status="active",
            source="wework",
            metadata_json={"collection_mode": "internal"},
        )
        for name in ("first", "second")
    ]
    rule = _creation_rule(project, test_user)
    rule.metadata_json["event_config"]["subscription_id"] = second.id
    test_db.add_all([first, second, rule])
    test_db.commit()
    monkeypatch.setattr(
        "app.services.project_event_wakeup.notify_native_events", AsyncMock()
    )
    monkeypatch.setattr(writes, "notify_committed_events", Mock())
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )

    item = {"title": "Feedback", "automation_rule_id": rule.id}
    await wework_space.create_board_item(token, item, space["space_id"])
    batch = {
        "operation_key": "selected-hook",
        "items": [{"request_id": "one", "space": space, "item": item}],
    }
    result = dispatch("batch_create_board_items", token, batch)
    assert result["counts"]["succeeded"] == 1, result
    receipts = test_db.query(ProjectIncomingEvent).all()
    assert len(receipts) == 2
    for receipt in receipts:
        assert receipt.parent_id == second.id
        assert receipt.metadata_json["feedback_handoff_revision"] == "original"
        assert (
            receipt.storage_prefix == f"{READY_EVENT_PREFIX}public:{receipt.public_id}"
        )

    second.status = "disabled"
    test_db.commit()
    with pytest.raises(HTTPException) as stale:
        await wework_space.create_board_item(token, item, space["space_id"])
    assert stale.value.detail["code"] == "automation_selection_stale"
    assert test_db.query(ProjectIncomingEvent).count() == 2


@pytest.mark.usefixtures("fake_im_session_cache")
async def test_delayed_creation_keeps_manual_assignment_but_allows_title_edits(
    board,
    test_db: Session,
    test_user: User,
    test_admin_user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, token, space = board
    for resource, resource_id in (
        ("CloudProject", project.id),
        ("Workspace", project.workspace_id),
    ):
        test_db.add(
            ResourceMember.create(
                resource_type=resource,
                resource_id=int(resource_id),
                entity_id=str(test_admin_user.id),
                role="Developer",
                status="approved",
            )
        )
    rule = _creation_rule(project, test_user)
    rule.metadata_json.pop("feedback_handoff_grant")
    rule.metadata_json["event_config"].pop("feedback_handoff")
    test_db.add(rule)
    test_db.commit()
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )
    space_id = space["space_id"]
    batch = {
        "operation_key": "delayed",
        "items": [
            {
                "request_id": key,
                "space": space,
                "item": {"title": key, "notify_assignee": False},
            }
            for key in ("changed", "edited")
        ],
    }
    result = dispatch("batch_create_board_items", token, batch)
    changed, edited = [item["target"]["item_id"] for item in result["results"]]
    assigned = await wework_space.assign_board_item(
        token, "user", str(test_admin_user.id), space_id, changed, False
    )
    await wework_space.update_board_item(
        token, {"version": 1, "title": "New title"}, space_id, edited
    )
    assert await project_incoming_hook_service.check_pending(test_db) == 2
    final = wework_space.get_board_item(token, space_id, changed)
    assert final["assignee_user_id"] == test_admin_user.id
    assert final["version"] == assigned["version"]
    assert wework_space.get_board_item(token, space_id, edited)["title"] == "New title"
    assert {run.task_id: run.status for run in test_db.query(ProjectAutomationRun)} == {
        changed: "skipped",
        edited: "succeeded",
    }


@pytest.mark.parametrize("provider", ["github", "gitlab"])
@pytest.mark.parametrize("reassigned", [False, True])
@pytest.mark.usefixtures("fake_im_session_cache")
async def test_external_creation_only_records_the_selected_automation(
    board,
    test_db: Session,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    provider: str,
    reassigned: bool,
) -> None:
    project, token, space = board
    project.metadata_json = {"task_provider": provider}
    first = _creation_rule(project, test_user)
    first.id = "ordinary"
    first.metadata_json.pop("feedback_handoff_grant")
    first.metadata_json["event_config"].pop("feedback_handoff")
    test_db.add(first)
    test_db.commit()
    _mock_issue(monkeypatch)
    monkeypatch.setattr("app.core.async_utils.schedule_async_task", Mock())
    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background", AsyncMock()
    )

    async def create(title: str, **fields: Any) -> dict[str, Any]:
        return await wework_space.create_board_item(
            token, {"title": title, **fields}, space["space_id"]
        )

    explicit = await create("Assigned", assignee_user_id=test_user.id)
    assert explicit["assignee_user_id"] == test_user.id
    assert test_db.query(ProjectIncomingEvent).count() == 0
    second = _creation_rule(project, test_user)
    test_db.add(second)
    test_db.commit()
    with pytest.raises(HTTPException) as stale:
        await create("Stale", automation_rule_id="missing")
    assert stale.value.status_code == 409
    assert stale.value.detail["code"] == "automation_selection_stale"
    with pytest.raises(HTTPException) as ambiguous:
        await create("Ambiguous")
    assert ambiguous.value.status_code == 409
    assert ambiguous.value.detail["code"] == "automation_selection_required"
    # The in-memory provider keeps its last write, even across SQL rollbacks.
    assert (
        wework_space.get_board_item(token, space["space_id"], explicit["id"])["title"]
        == "Assigned"
    )
    if reassigned:
        # Defer only the immediate wake-up. The real consumer must check the
        # live provider label even when there is no local assignment journal.
        with monkeypatch.context() as delayed:
            delayed.setattr(project_incoming_hook_service, "process_event", AsyncMock())
            await create("Selected", automation_rule_id=second.id)
        external = wework_space.external_loop_item_provider
        labels = ["wegent:assignee:agent:new-owner"]
        external._update_issue(project, 1, {"labels": labels})
        assert await project_incoming_hook_service.check_pending(test_db) == 1
        assert external._get_issue(project, 1)["labels"] == labels
    else:
        # A link badge may already have materialized the provider's index.
        selected = await create(
            "Selected",
            automation_rule_id=second.id,
            description=(
                "https://github.com/org/repo/pull/10" if provider == "github" else ""
            ),
        )
        assert selected["assignee_user_id"] == test_user.id
    receipt = test_db.query(ProjectIncomingEvent).one()
    assert receipt.metadata_json["automation_id"] == second.id
    assert "feedback_handoff_revision" not in receipt.metadata_json
    run = test_db.query(ProjectAutomationRun).one()
    assert run.parent_id == second.id
    assert run.status == ("skipped" if reassigned else "succeeded")


def update_request(items: list[LoopItem], space: dict[str, str]) -> dict[str, Any]:
    return {
        "operation_key": "receipt-visibility",
        "items": [
            {
                "request_id": str(index),
                "target": {"space": space, "item_id": item.id},
                "expected_version": 1,
                "patch": {"title": f"Committed {index}"},
            }
            for index, item in enumerate(items)
        ],
    }


@pytest.mark.parametrize("delete_before_initial_response", [False, True])
def test_deleted_item_redacts_only_its_projection_without_replay(
    board, test_db, test_user, monkeypatch, delete_before_initial_response
):
    project, token, space = board
    items = add_items(test_db, project, test_user, 2)
    request = update_request(items, space)
    original_view = writes._view

    def delete_then_view(db, caller, row):
        items[0].deleted_at = datetime.now()
        db.commit()
        return original_view(db, caller, row)

    with monkeypatch.context() as patcher:
        if delete_before_initial_response:
            patcher.setattr(writes, "_view", delete_then_view)
        initial = dispatch("batch_update_board_items", token, request)
    operation_id = initial["operation_id"]
    row = test_db.get(LoopNode, operation_id)
    original_metadata = copy.deepcopy(row.metadata_json)
    if not delete_before_initial_response:
        items[0].deleted_at = datetime.now()
        test_db.commit()

    receipt = dispatch("get_board_operation", token, {"operation_id": operation_id})

    assert receipt["state"] == "completed"
    assert receipt["counts"]["succeeded"] == 2
    assert receipt["counts"]["failed"] == 0
    assert receipt["results"][0] == {
        "request_id": "0",
        "state": "succeeded",
        "committed": True,
        "error": {
            "code": "result_unavailable",
            "message": "Committed result is unavailable under current access",
            "retryable": False,
        },
    }
    assert receipt["results"][1] == original_metadata["results"][1]
    assert items[0].id not in str(receipt)
    assert "Committed 0" not in str(receipt)
    if delete_before_initial_response:
        assert initial == receipt
    assert dispatch("batch_update_board_items", token, request) == receipt
    assert (
        dispatch(
            "get_board_operation", token, {"operation_key": request["operation_key"]}
        )
        == receipt
    )
    assert (
        test_db.query(LoopItem).filter_by(cloud_project_id=str(project.id)).count() == 2
    )
    assert [test_db.get(LoopItem, item.id).version for item in items] == [2, 2]
    assert test_db.get(LoopNode, operation_id).metadata_json == original_metadata

    items[0].deleted_at = None
    items[0].title = "Later visible content"
    items[0].version = 3
    test_db.commit()
    restored = dispatch("get_board_operation", token, {"operation_id": operation_id})
    assert restored["results"] == original_metadata["results"]
    assert restored["results"][0]["result"]["title"] == "Committed 0"
    assert restored["results"][0]["item_version"] == 2


def test_revoked_project_membership_still_hides_the_whole_receipt(
    board, test_db, test_user, test_admin_user
):
    project, token, space = board
    # Keep this caller's access in the direct grant, not inherited space ownership.
    workspace = test_db.get(Kind, int(project.workspace_id))
    workspace.user_id = test_admin_user.id
    test_db.commit()
    items = add_items(test_db, project, test_user, 2)
    request = update_request(items, space)
    committed = dispatch("batch_update_board_items", token, request)
    member = (
        test_db.query(ResourceMember)
        .filter_by(
            resource_type="CloudProject",
            resource_id=int(project.id),
            entity_type="user",
            entity_id=str(test_user.id),
        )
        .one()
    )
    member.status = "rejected"
    test_db.commit()

    for name, arguments in [
        ("get_board_operation", {"operation_id": committed["operation_id"]}),
        ("batch_update_board_items", request),
    ]:
        with pytest.raises(HTTPException) as denied:
            dispatch(name, token, arguments)
        assert denied.value.status_code == 404
        assert "Committed" not in str(denied.value.detail)
    member.status = "approved"
    test_db.commit()
    assert (
        dispatch(
            "get_board_operation", token, {"operation_id": committed["operation_id"]}
        )
        == committed
    )
    assert [item.version for item in items] == [2, 2]


def test_receipt_projection_does_not_mask_database_failures(
    board, test_db, test_user, monkeypatch
):
    project, token, space = board
    items = add_items(test_db, project, test_user, 1)
    committed = dispatch(
        "batch_update_board_items", token, update_request(items, space)
    )
    error = OperationalError("SELECT loop_items", {}, RuntimeError("connection failed"))

    def broken_read(*_args, **_kwargs):
        raise error

    monkeypatch.setattr(wework_space, "_read_item", broken_read)
    with pytest.raises(OperationalError) as failed:
        dispatch(
            "get_board_operation", token, {"operation_id": committed["operation_id"]}
        )
    assert failed.value is error
