# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Tests for project event-source normalization."""

import json
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.api.endpoints.project_incoming_hooks import _event_view
from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemChangeRequestIndex,
    LoopItemTaskBinding,
    ProjectAutomationRule,
    ProjectAutomationRun,
    ProjectIncomingEvent,
    ProjectIncomingHook,
)
from app.schemas.project_incoming_hook import ChangeRequestBindingInput
from app.services import project_change_request_index, runtime_work_service
from app.services.project_change_request_bindings import (
    project_change_request_binding_service,
)
from app.services.project_change_request_index import index_key
from app.services.project_event_sources import (
    event_source_catalog,
    normalize_observed_resource,
    normalize_webhook_events,
    resource_matches,
)
from app.services.project_incoming_hooks import (
    parse_incoming_body,
    project_incoming_hook_service,
)
from tests.utils.collaboration import authorize_project


def test_normalize_github_failed_check() -> None:
    events = normalize_webhook_events(
        "github",
        {
            "action": "completed",
            "check_run": {
                "id": 100,
                "status": "completed",
                "conclusion": "failure",
                "head_sha": "abc1234",
                "pull_requests": [
                    {
                        "number": 12,
                        "html_url": "https://github.example/acme/app/pull/12",
                        "head": {"ref": "fix/checks", "sha": "abc1234"},
                        "base": {"ref": "main"},
                    }
                ],
            },
            "repository": {
                "id": 42,
                "full_name": "acme/app",
                "html_url": "https://github.example/acme/app",
            },
        },
        {"x-github-event": "check_run"},
    )

    assert len(events) == 1
    assert events[0].event_type == "change_request.checks_failed"
    assert events[0].resource["path"] == "acme/app"
    assert events[0].subject["number"] == 12
    assert events[0].subject["head_commit"] == "abc1234"


def test_normalize_gitlab_merge_conflict() -> None:
    events = normalize_webhook_events(
        "gitlab",
        {
            "object_kind": "merge_request",
            "project": {
                "id": 9,
                "path_with_namespace": "acme/app",
                "web_url": "https://gitlab.example/acme/app",
            },
            "object_attributes": {
                "iid": 8,
                "url": "https://gitlab.example/acme/app/-/merge_requests/8",
                "source_branch": "fix/conflict",
                "target_branch": "main",
                "detailed_merge_status": "cannot_be_merged",
                "last_commit": {"id": "def5678"},
            },
        },
        {"x-gitlab-event": "Merge Request Hook"},
    )

    assert len(events) == 1
    assert events[0].event_type == "change_request.merge_conflict"
    assert events[0].subject["number"] == 8
    assert events[0].subject["repository"] == "acme/app"


def test_normalize_github_review_submitted() -> None:
    events = normalize_webhook_events(
        "github",
        {
            "action": "submitted",
            "review": {
                "id": 9,
                "state": "approved",
                "user": {"id": 1, "login": "alice"},
            },
            "pull_request": {
                "number": 12,
                "html_url": "https://github.example/acme/app/pull/12",
                "head": {"ref": "fix/review", "sha": "abc1234"},
                "base": {"ref": "main"},
            },
            "repository": {
                "id": 42,
                "full_name": "acme/app",
                "html_url": "https://github.example/acme/app",
            },
        },
        {"x-github-event": "pull_request_review"},
    )

    assert len(events) == 1
    assert events[0].event_type == "change_request.review_submitted"
    assert events[0].payload["author"] == {"id": 1, "login": "alice"}


def test_normalize_github_review_comment_created() -> None:
    events = normalize_webhook_events(
        "github",
        {
            "action": "created",
            "comment": {"id": 5, "user": {"id": 2, "login": "bob"}},
            "pull_request": {
                "number": 12,
                "html_url": "https://github.example/acme/app/pull/12",
                "head": {"ref": "fix/review", "sha": "abc1234"},
                "base": {"ref": "main"},
            },
            "repository": {
                "id": 42,
                "full_name": "acme/app",
                "html_url": "https://github.example/acme/app",
            },
        },
        {"x-github-event": "pull_request_review_comment"},
    )

    assert len(events) == 1
    assert events[0].event_type == "change_request.comment_created"
    assert events[0].payload["author"] == {"id": 2, "login": "bob"}


def test_normalize_gitlab_user_note_created() -> None:
    events = normalize_webhook_events(
        "gitlab",
        {
            "object_kind": "note",
            "user": {"id": 4, "username": "dave", "name": "Dave"},
            "object_attributes": {
                "id": 100,
                "note": "Please fix this",
                "system": False,
                "action": "create",
            },
            "merge_request": {
                "iid": 8,
                "url": "https://gitlab.example/acme/app/-/merge_requests/8",
                "source_branch": "fix/approve",
                "target_branch": "main",
                "last_commit": {"id": "def5678"},
            },
            "project": {
                "id": 9,
                "path_with_namespace": "acme/app",
                "web_url": "https://gitlab.example/acme/app",
            },
        },
        {"x-gitlab-event": "Note Hook"},
    )

    assert len(events) == 1
    assert events[0].event_type == "change_request.comment_created"
    assert events[0].payload["author"] == {
        "id": 4,
        "username": "dave",
        "name": "Dave",
    }


def test_normalize_gitlab_system_note_ignored() -> None:
    events = normalize_webhook_events(
        "gitlab",
        {
            "object_kind": "note",
            "object_attributes": {
                "id": 101,
                "note": "approved this merge request",
                "system": True,
                "action": "create",
            },
            "merge_request": {"iid": 8},
            "project": {
                "id": 9,
                "path_with_namespace": "acme/app",
                "web_url": "https://gitlab.example/acme/app",
            },
        },
        {"x-gitlab-event": "Note Hook"},
    )

    assert events == []


def test_normalize_gitlab_note_update_ignored() -> None:
    events = normalize_webhook_events(
        "gitlab",
        {
            "object_kind": "note",
            "user": {"id": 4, "username": "dave"},
            "object_attributes": {
                "id": 100,
                "note": "Please fix this",
                "system": False,
                "action": "update",
            },
            "merge_request": {"iid": 8},
            "project": {
                "id": 9,
                "path_with_namespace": "acme/app",
                "web_url": "https://gitlab.example/acme/app",
            },
        },
        {"x-gitlab-event": "Note Hook"},
    )

    assert events == []


def test_event_source_catalog_event_types_per_source() -> None:
    catalog = {item["source_type"]: item for item in event_source_catalog()}

    assert "change_request.review_submitted" in catalog["github"]["event_types"]
    assert "change_request.checks_completed" in catalog["github"]["event_types"]
    assert "change_request.checks_completed" not in catalog["gitlab"]["event_types"]
    assert "change_request.approved" not in catalog["github"]["event_types"]
    assert "change_request.approved" not in catalog["gitlab"]["event_types"]
    assert "change_request.review_submitted" not in catalog["gitlab"]["event_types"]


def test_observed_resource_matches_vendor_numeric_identity_by_path() -> None:
    configured = normalize_observed_resource(
        "github",
        {
            "resource_type": "repository",
            "url": "https://github.example/acme/app",
        },
    )
    observed = {
        "resource_type": "repository",
        "instance_url": "https://github.example",
        "external_id": "42",
        "path": "acme/app",
    }

    assert resource_matches(configured, observed)
    assert resource_matches(configured, {**observed, "path": "/Acme/App.GIT/"})


def test_observed_resource_rejects_different_instance() -> None:
    configured = normalize_observed_resource(
        "github",
        {
            "resource_type": "repository",
            "url": "https://github.example/acme/app",
        },
    )
    observed = {
        "resource_type": "repository",
        "instance_url": "https://other-github.example",
        "external_id": "42",
        "path": "acme/app",
    }

    assert not resource_matches(configured, observed)


def test_local_mock_instance_matches_vendor_web_instance_by_path() -> None:
    configured = normalize_observed_resource(
        "github",
        {
            "resource_type": "repository",
            "url": "http://127.0.0.1:54321/acme/app",
        },
    )
    observed = {
        "resource_type": "repository",
        "instance_url": "https://github.localhost",
        "external_id": "acme/app",
        "path": "acme/app",
    }

    assert resource_matches(configured, observed)


def test_parse_json_object() -> None:
    assert parse_incoming_body(
        json.dumps({"event_type": "document.changed"}).encode(),
        "application/json",
    ) == {"event_type": "document.changed"}


def test_normalize_generic_subject_preserves_fallback_id() -> None:
    events = normalize_webhook_events(
        "generic",
        {
            "event_type": "document.changed",
            "resource": {"url": "https://example.invalid/docs"},
            "subject": {"id": ""},
            "version": "42",
        },
        {},
    )

    assert len(events) == 1
    assert events[0].subject["id"] == "42"


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        json.dumps(["not", "an", "object"]).encode(),
    ],
)
def test_parse_rejects_invalid_payload(raw: bytes) -> None:
    with pytest.raises(ValueError):
        parse_incoming_body(raw, "application/json")


@pytest.mark.asyncio
async def test_unresolved_change_request_event_resumes_after_binding(
    test_db,
    test_user,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = CloudProject(
        project_key="REBIND",
        name="Late binding",
        created_by_user_id=test_user.id,
        storage_prefix="projects/late-binding",
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.flush()
    subscription = ProjectIncomingHook(
        public_id="late-binding-subscription",
        cloud_project_id=str(project.id),
        name="GitHub",
        source="github",
        status="active",
        created_by_user_id=test_user.id,
        metadata_json={
            "schema_version": 1,
            "source_type": "github",
            "collection_mode": "webhook",
            "resource": normalize_observed_resource(
                "github",
                {
                    "resource_type": "repository",
                    "url": "https://github.example/acme/app",
                },
            ),
        },
    )
    test_db.add(subscription)
    test_db.flush()
    rule = ProjectAutomationRule(
        cloud_project_id=str(project.id),
        title="Repair failed checks",
        description="Repair the failing checks.",
        status="enabled",
        created_by_user_id=test_user.id,
        metadata_json={
            "trigger_type": "event",
            "event_type": "change_request.checks_failed",
            "event_config": {
                "subscription_id": str(subscription.id),
                "execution_target": "continue_binding",
            },
        },
    )
    payload = {
        "action": "completed",
        "check_run": {
            "id": 100,
            "status": "completed",
            "conclusion": "failure",
            "head_sha": "abc1234",
            "pull_requests": [
                {
                    "number": 7,
                    "html_url": "https://github.example/acme/app/pull/7",
                    "head": {"ref": "fix/checks", "sha": "abc1234"},
                    "base": {"ref": "main"},
                }
            ],
        },
        "repository": {
            "id": 42,
            "full_name": "acme/app",
            "html_url": "https://github.example/acme/app",
        },
    }
    event = ProjectIncomingEvent(
        public_id="late-binding-event",
        cloud_project_id=str(project.id),
        parent_id=str(subscription.id),
        title="github: check_run",
        source="github",
        status="received",
        created_by_user_id=test_user.id,
        metadata_json={
            "schema_version": 1,
            "collection_mode": "webhook",
            "attempt_count": 0,
            "payload": payload,
            "headers": {"x-github-event": "check_run"},
        },
    )
    test_db.add_all([rule, event])
    test_db.commit()

    monkeypatch.setattr(
        "app.tasks.robot_queue_tasks.consume_queues_background",
        AsyncMock(),
    )
    # One webhook can serve both exact and legacy rules. Neither the direct
    # Python worker nor the sweep may consume it before the Rust scheduler.
    strict = ProjectAutomationRule(
        cloud_project_id=str(project.id),
        path=f"pr-webhook:check:{subscription.id}",
        title="Verify checks",
        description="Verify the bound revision.",
        status="enabled",
        created_by_user_id=test_user.id,
        metadata_json={
            "trigger_type": "event",
            "event_type": "change_request.checks_failed",
            "event_config": {
                "subscription_id": str(subscription.id),
                "execution_target": "continue_binding",
                "require_head_match": True,
            },
        },
    )
    test_db.add(strict)
    test_db.commit()
    assert (
        await project_incoming_hook_service.process_event(test_db, str(event.id)) == 0
    )
    assert await project_incoming_hook_service.check_pending(test_db) == 0
    test_db.refresh(event)
    assert event.status == "received"
    assert event.metadata_json["attempt_count"] == 0
    assert test_db.query(ProjectAutomationRun).count() == 0
    strict.status = "disabled"
    # A parked receipt still owns a native queue wake-up after disabling its
    # rule. The Python worker must leave that handoff to the native scheduler.
    original_metadata = event.metadata_json
    event.metadata_json = {
        **original_metadata,
        "continuation_wait": {"key": "session", "deadline": 123},
    }
    event.status = "queued"
    test_db.commit()
    assert await project_incoming_hook_service.check_pending(test_db) == 0
    assert (
        await project_incoming_hook_service.process_event(test_db, str(event.id)) == 0
    )
    test_db.refresh(event)
    assert event.status == "queued"
    assert event.metadata_json["attempt_count"] == 0
    event.metadata_json = original_metadata
    event.status = "received"
    test_db.commit()
    await project_incoming_hook_service.process_event(test_db, str(event.id))

    test_db.refresh(event)
    first_run = test_db.query(ProjectAutomationRun).one()
    assert event.status == "unresolved"
    assert first_run.status == "skipped"
    assert "binding" in first_run.description.lower()

    item = LoopItem(
        cloud_project_id=str(project.id),
        title="Original task",
        status="pending",
        created_by_user_id=test_user.id,
    )
    test_db.add(item)
    test_db.flush()
    binding = LoopItemTaskBinding(
        cloud_project_id=str(project.id),
        loop_item_id=item.id,
        task_user_id=test_user.id,
        device_id="desktop-1",
        task_id="runtime-task-1",
        task_title="Original task",
        linked_by_user_id=test_user.id,
        metadata_json={},
    )
    test_db.add(binding)
    test_db.flush()
    strict.status = "enabled"
    project_change_request_binding_service.upsert(
        test_db,
        binding=binding,
        values=ChangeRequestBindingInput(
            provider="github",
            url="https://github.example/acme/app/pull/7",
            number=7,
            head_branch="fix/checks",
            base_branch="main",
            head_commit="abc1234",
            source="runtime",
        ),
    )

    test_db.refresh(event)
    assert event.status == "queued"
    assert _event_view(event).status == "received"
    assert event.storage_prefix == f"evt:due:0:id:{event.id}"
    assert await project_incoming_hook_service.check_pending(test_db) == 0
    test_db.refresh(event)
    assert event.status == "queued"
    assert event.metadata_json["attempt_count"] == 1
    strict.status = "disabled"
    test_db.commit()
    send_runtime_message = AsyncMock(
        return_value=SimpleNamespace(accepted=True, error=None)
    )
    monkeypatch.setattr(
        runtime_work_service,
        "send_runtime_message",
        send_runtime_message,
    )

    assert await project_incoming_hook_service.check_pending(test_db) == 1

    test_db.refresh(event)
    test_db.refresh(first_run)
    assert event.status == "processed"
    assert test_db.query(ProjectAutomationRun).count() == 1
    assert first_run.status == "succeeded"
    assert first_run.task_id == str(item.id)
    send_runtime_message.assert_awaited_once()


def _active_pr_indexes(test_db):
    return test_db.query(LoopItemChangeRequestIndex).filter(
        LoopItemChangeRequestIndex.sort_order >= 0
    )


def test_pr_lookup_key_is_shared_by_the_webhook_worker() -> None:
    identity = ("github", "https://github.com", "acme/app", 7)
    assert index_key("42", identity) == "6c88e59df556341dd200c74cca14c8c8c55b"
    assert index_key("42", identity) != index_key("43", identity)


@pytest.fixture
def bound_change_request(
    test_db,
    test_user,
) -> tuple[LoopItemTaskBinding, LoopItemTaskBinding, ChangeRequestBindingInput]:
    project = CloudProject(
        project_key="UNIQUECR",
        name="Unique change request",
        created_by_user_id=test_user.id,
        storage_prefix="projects/unique-change-request",
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.flush()
    first_item = LoopItem(
        cloud_project_id=project.id,
        title="First",
        status="pending",
        created_by_user_id=test_user.id,
    )
    second_item = LoopItem(
        cloud_project_id=project.id,
        title="Second",
        status="pending",
        created_by_user_id=test_user.id,
    )
    test_db.add_all([first_item, second_item])
    test_db.flush()
    first = LoopItemTaskBinding(
        cloud_project_id=project.id,
        loop_item_id=first_item.id,
        task_user_id=test_user.id,
        device_id="desktop-1",
        task_id="runtime-1",
        linked_by_user_id=test_user.id,
        metadata_json={},
    )
    second = LoopItemTaskBinding(
        cloud_project_id=project.id,
        loop_item_id=second_item.id,
        task_user_id=test_user.id,
        device_id="desktop-2",
        task_id="runtime-2",
        linked_by_user_id=test_user.id,
        metadata_json={},
    )
    test_db.add_all([first, second])
    test_db.flush()
    values = ChangeRequestBindingInput(
        provider="github",
        url="https://github.com/acme/app/pull/7",
        number=7,
        head_branch="fix/checks",
        base_branch="main",
        head_commit="abc1234",
        source="runtime",
    )

    project_change_request_binding_service.upsert(
        test_db,
        binding=first,
        values=values,
    )
    return first, second, values


def test_change_request_cannot_bind_to_two_active_tasks(
    test_db,
    bound_change_request,
) -> None:
    first, second, values = bound_change_request
    for duplicate in (
        values,
        values.model_copy(update={"url": "https://github.com/ACME/App/pull/7"}),
        values.model_copy(update={"url": "https://github.com/ACME/App.GIT/pull/7"}),
    ):
        with pytest.raises(HTTPException) as exc_info:
            project_change_request_binding_service.upsert(
                test_db, binding=second, values=duplicate
            )
        assert exc_info.value.status_code == 409
    index = _active_pr_indexes(test_db).one()
    assert index.parent_id == first.id
    assert index.sort_order == 0
    assert index.cloud_project_id == first.cloud_project_id


def test_index_is_atomic_and_requeues_only_the_confirmed_revision(
    test_db, bound_change_request
) -> None:
    first, _, values = bound_change_request
    index = _active_pr_indexes(test_db).one()
    first_id = first.id
    previous = index.public_id

    # A delivery that rolls back must leave both the link and index untouched.
    additional = values.model_copy(
        update={"number": 8, "url": "https://github.com/acme/app/pull/8"}
    )
    project_change_request_binding_service.upsert(
        test_db, binding=first, values=additional, commit=False
    )
    assert _active_pr_indexes(test_db).count() == 2
    test_db.rollback()
    assert len(first.change_requests) == 1
    assert _active_pr_indexes(test_db).one().public_id == previous
    assert index.parent_id == first_id

    project_change_request_binding_service.upsert(
        test_db, binding=first, values=additional
    )
    # The Rust consumer stores one normalized completion per delivery. A
    # refresh must only requeue completions for the head just confirmed.
    pending = []
    for sha in ("a" * 40, "b" * 40):
        signal = {
            "event_type": "change_request.checks_completed",
            "subject": {**first.change_requests[1], "head_commit": sha},
        }
        pending.append(
            ProjectIncomingEvent(
                source="github",
                status="unresolved",
                cloud_project_id=first.cloud_project_id,
                metadata_json={"normalized_events": [signal]},
            )
        )
    test_db.add_all(pending)
    test_db.flush()
    updated = additional.model_copy(update={"head_commit": "a" * 40})
    project_change_request_binding_service.upsert(
        test_db, binding=first, values=updated
    )
    other = (
        _active_pr_indexes(test_db)
        .filter(LoopItemChangeRequestIndex.public_id != previous)
        .one()
    )
    assert first.change_requests[other.sort_order]["head_commit"] == "a" * 40
    assert other.sort_order == 1
    assert [event.status for event in pending] == ["received", "unresolved"]


def test_exact_receipts_survive_backlog_and_concurrent_confirmation(
    test_db, bound_change_request, monkeypatch
) -> None:
    wakeups: list[str] = []
    monkeypatch.setattr(
        "app.services.project_event_wakeup.notify_committed_events", wakeups.extend
    )
    binding, _, values = bound_change_request
    key = _active_pr_indexes(test_db).one().public_id
    path = f"pr-wait:{key}:{'a' * 40}"
    receipts = [
        ProjectIncomingEvent(
            source="github",
            cloud_project_id=binding.cloud_project_id,
            status=state,
            path=route,
            created_at=datetime(2026, 1, 1),
            metadata_json={"attempt_count": 1, "payload": {"original": True}},
        )
        for state, route in [
            ("unresolved", path),
            ("processing", path),
            ("unresolved", f"pr-wait:{key}:{'b'*40}"),
            ("processed", path),
        ]
    ]
    test_db.add_all(receipts)
    test_db.add_all(
        ProjectIncomingEvent(
            source="github",
            cloud_project_id=binding.cloud_project_id,
            status="unresolved",
            created_at=datetime(2026, 2, 1),
            metadata_json={},
        )
        for _ in range(201)
    )
    test_db.commit()
    claimed = receipts[1].version
    confirmed = values.model_copy(update={"head_commit": "A" * 40})
    project_change_request_binding_service.upsert(
        test_db, binding=binding, values=confirmed, commit=False
    )
    assert not wakeups
    test_db.rollback()
    test_db.commit()
    assert not wakeups

    savepoint = test_db.begin_nested()
    project_change_request_binding_service.upsert(
        test_db, binding=binding, values=confirmed, commit=False
    )
    savepoint.rollback()
    test_db.commit()
    assert not wakeups

    project_change_request_binding_service.upsert(
        test_db, binding=binding, values=confirmed
    )
    assert sorted(wakeups) == sorted(receipt.id for receipt in receipts[:2])
    for receipt in receipts:
        test_db.refresh(receipt)
    assert [_event_view(receipt).status for receipt in receipts] == [
        "received",
        "received",
        "unresolved",
        "processed",
    ]
    assert receipts[1].version == claimed + 1 and not receipts[1].path
    assert receipts[1].metadata_json["payload"] == {"original": True}
    assert receipts[1].metadata_json["attempt_count"] == 0
    assert test_db.query(ProjectIncomingEvent).filter_by(status="queued").count() == 2


def test_ambiguous_change_request_resolution_does_not_guess(
    test_db,
    test_user,
    monkeypatch,
) -> None:
    # Duplicate legacy owners can arrive in different discovery pages.
    monkeypatch.setattr(project_change_request_index, "_PAGE_SIZE", 1)
    project = CloudProject(
        project_key="AMBIGCR",
        name="Ambiguous change request",
        created_by_user_id=test_user.id,
        storage_prefix="projects/ambiguous-change-request",
    )
    authorize_project(test_db, project)
    test_db.add(project)
    test_db.flush()
    change_request = {
        "provider": "github",
        "instance_url": "https://github.com",
        "repository": "acme/app",
        "number": 7,
        "url": "https://github.com/acme/app/pull/7",
    }
    for index in range(2):
        requests = [change_request]
        if index == 0:
            requests.append(
                {
                    **change_request,
                    "number": 9,
                    "url": "https://github.com/acme/app/pull/9",
                }
            )
        item = LoopItem(
            cloud_project_id=project.id,
            title=f"Task {index}",
            status="pending",
            created_by_user_id=test_user.id,
        )
        test_db.add(item)
        test_db.flush()
        test_db.add(
            LoopItemTaskBinding(
                cloud_project_id=project.id,
                loop_item_id=item.id,
                task_user_id=test_user.id,
                device_id=f"desktop-{index}",
                task_id=f"runtime-{index}",
                linked_by_user_id=test_user.id,
                metadata_json={"change_requests": requests},
            )
        )
    test_db.commit()

    resolution = project_change_request_binding_service.resolve(
        test_db,
        project_id=str(project.id),
        subject=change_request,
    )

    assert resolution.binding is None
    assert (
        resolution.reason == "Multiple active task bindings matched the change request"
    )
    with pytest.raises(HTTPException) as rejected:
        project_change_request_binding_service.upsert(
            test_db,
            binding=test_db.query(LoopItemTaskBinding)
            .filter_by(task_id="runtime-0")
            .one(),
            values=ChangeRequestBindingInput(
                provider="github", url=change_request["url"], number=7, source="runtime"
            ),
        )
    assert rejected.value.status_code == 409
    test_db.rollback()
    assert test_db.query(LoopItemChangeRequestIndex).count() == 0

    # A different PR can initialize the project after the aborted attempt.
    first, second = (
        test_db.query(LoopItemTaskBinding).order_by(LoopItemTaskBinding.task_id).all()
    )
    project_change_request_binding_service.upsert(
        test_db,
        binding=first,
        values=ChangeRequestBindingInput(
            provider="github",
            url="https://github.com/acme/app/pull/8",
            number=8,
            source="runtime",
        ),
    )
    lookup = {row.public_id: row for row in _active_pr_indexes(test_db)}
    legacy = index_key(str(project.id), ("github", "https://github.com", "acme/app", 9))
    assert len(lookup) == 2 and lookup[legacy].parent_id == first.id
    assert lookup[legacy].sort_order == 1
    second.unlinked_at = datetime(2026, 10, 16)
    test_db.commit()
    project_change_request_binding_service.upsert(
        test_db,
        binding=first,
        values=ChangeRequestBindingInput(
            provider="github", url=change_request["url"], number=7, source="runtime"
        ),
    )
    assert _active_pr_indexes(test_db).count() == 3


@pytest.mark.parametrize("removed", ["unlinked_at", "deleted_at"])
def test_removed_session_cannot_resume_a_change_request(
    test_db, test_user, removed: str
) -> None:
    project = CloudProject(
        project_key="REMOVEDCR",
        name="Removed session",
        created_by_user_id=test_user.id,
    )
    authorize_project(test_db, project)
    item = LoopItem(
        cloud_project_id=project.id,
        title="Historical task",
        status="in_progress",
        created_by_user_id=test_user.id,
    )
    test_db.add(item)
    test_db.flush()
    binding = LoopItemTaskBinding(
        cloud_project_id=project.id,
        loop_item_id=item.id,
        task_user_id=test_user.id,
        device_id="electron-device",
        task_id="historical-session",
        linked_by_user_id=test_user.id,
    )
    test_db.add(binding)
    test_db.flush()
    change_request = project_change_request_binding_service.upsert(
        test_db,
        binding=binding,
        values=ChangeRequestBindingInput(
            provider="github",
            url="https://github.com/acme/app/pull/7",
            number=7,
            source="runtime",
        ),
    )
    setattr(binding, removed, datetime(2026, 10, 16))
    if removed == "deleted_at":
        _active_pr_indexes(test_db).one().deleted_at = binding.deleted_at
    test_db.commit()

    resolution = project_change_request_binding_service.resolve(
        test_db, project_id=str(project.id), subject=change_request
    )

    assert resolution.binding is None
    assert resolution.reason == "No active task binding was found"

    with pytest.raises(HTTPException) as rejected:
        project_change_request_binding_service.upsert(
            test_db,
            binding=binding,
            values=ChangeRequestBindingInput(
                provider="github", url=change_request["url"], number=7, source="runtime"
            ),
        )
    assert rejected.value.status_code == 404
    replacement = LoopItemTaskBinding(
        cloud_project_id=project.id,
        loop_item_id=item.id,
        task_user_id=test_user.id,
        device_id="electron-device",
        task_id="current-session",
        linked_by_user_id=test_user.id,
    )
    test_db.add(replacement)
    test_db.flush()
    project_change_request_binding_service.upsert(
        test_db,
        binding=replacement,
        values=ChangeRequestBindingInput(
            provider="github", url=change_request["url"], number=7, source="runtime"
        ),
    )
    index = _active_pr_indexes(test_db).one()
    assert index.parent_id == replacement.id
    assert index.deleted_at is None
