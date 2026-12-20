# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import sessionmaker

from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemChangeRequestIndex,
    LoopItemTaskBinding,
    ProjectAutomationRule,
    ProjectIncomingHook,
)
from app.schemas.issue_workflow import ProjectWorkflowDefinition
from app.schemas.project_automation import (
    ProjectAutomationCreate,
    ProjectAutomationWorkflowMigration,
)
from app.schemas.project_incoming_hook import ChangeRequestBindingInput
from app.services import project_change_request_index as pr_index
from app.services.project_automations import project_automation_service
from app.services.project_change_request_bindings import (
    project_change_request_binding_service,
)
from scripts import backfill_project_automation_routes as backfill
from tests.utils.collaboration import authorize_project


def _legacy_workflow_migration(
    project: CloudProject,
    user_id: int,
) -> ProjectAutomationWorkflowMigration:
    workflow = ProjectWorkflowDefinition.model_validate(
        {
            "version": 3,
            "stage_mode": "dag",
            "advancement_policy": "manual",
            "nodes": [
                {
                    "id": "implement",
                    "name": "实现",
                    "prompt": "完成 Issue 中的要求",
                    "execution_mode": "robot",
                    "execution_config": {
                        "execution_device_id": "local-device",
                        "model": "gpt-5.6-codex",
                        "workspace_binding": {"type": "standalone"},
                    },
                }
            ],
        }
    )
    return ProjectAutomationWorkflowMigration(
        project_version=project.version,
        automation=ProjectAutomationCreate(
            name="旧 Issue 编排",
            prompt="执行旧 Issue 编排",
            trigger_type="event",
            event_type="task.status_changed",
            event_config={"transition": "entered_processing"},
            target_kind="human",
            target_id=str(user_id),
        ),
        workflow_definition=workflow,
    )


@pytest.fixture
def legacy_workflow(
    test_db, test_user
) -> tuple[CloudProject, ProjectAutomationWorkflowMigration]:
    project = CloudProject(
        project_key="MIGRATE",
        name="Migration project",
        created_by_user_id=test_user.id,
        storage_prefix="projects/migration",
    )
    authorize_project(test_db, project)
    request = _legacy_workflow_migration(project, test_user.id)
    project.metadata_json = {
        "workflow_definition": request.workflow_definition.model_dump(mode="json")
    }
    test_db.commit()
    return project, request


def test_migrate_workflow_atomically_promotes_legacy_definition(
    test_db, test_user, legacy_workflow
) -> None:
    project, request = legacy_workflow
    previous_version = project.version
    result = project_automation_service.migrate_workflow(
        test_db, str(project.id), test_user.id, request
    )

    test_db.refresh(project)
    rule = test_db.get(ProjectAutomationRule, result["workflow_automation_id"])
    assert rule is not None
    assert result["project_version"] == previous_version + 1
    assert project.metadata_json["workflow_automation_id"] == str(rule.id)
    assert project.metadata_json["workflow_definition"]["stage_mode"] == "none"
    runtime_workflow = rule.metadata_json["event_config"]["runtime_workflow_definition"]
    assert runtime_workflow["version"] == 3
    assert runtime_workflow["nodes"][0]["execution_config"]["model"] == "gpt-5.6-codex"


def test_migrate_workflow_rejects_stale_project_without_creating_rule(
    test_db, test_user, legacy_workflow
) -> None:
    project, values = legacy_workflow
    values.project_version += 1

    with pytest.raises(HTTPException) as exc_info:
        project_automation_service.migrate_workflow(
            test_db,
            str(project.id),
            test_user.id,
            values,
        )

    assert exc_info.value.status_code == 409
    assert (
        test_db.query(ProjectAutomationRule)
        .filter(ProjectAutomationRule.cloud_project_id == project.id)
        .count()
        == 0
    )


@pytest.fixture
def webhook_workflow(
    test_db, legacy_workflow
) -> tuple[CloudProject, ProjectIncomingHook, ProjectAutomationWorkflowMigration]:
    project, request = legacy_workflow
    hook = ProjectIncomingHook(
        id="975",
        cloud_project_id=str(project.id),
        source="github",
        status="active",
        metadata_json={"collection_mode": "webhook", "resource": {"path": "Acme/App"}},
    )
    test_db.add(hook)
    test_db.commit()
    return project, hook, request


@pytest.mark.parametrize(
    ("event", "config", "family"),
    [
        ("checks_completed", {"require_head_match": False}, "check"),
        ("checks_failed", {"excluded_check_apps": ["review-bot"]}, "check"),
        (
            "merge_conflict",
            {"require_head_match": True, "execution_target": "continue_binding"},
            "conflict",
        ),
        ("checks_failed", {}, None),
    ],
)
def test_migrate_workflow_routes_only_rust_webhooks(
    test_db, test_user, webhook_workflow, event, config, family
) -> None:
    project, hook, request = webhook_workflow
    request.automation.event_type = f"change_request.{event}"
    request.automation.event_config = {
        "subscription_id": int(hook.id),
        "repositories": ["/acme/app.GIT/"],
        **config,
    }
    result = project_automation_service.migrate_workflow(
        test_db, str(project.id), test_user.id, request
    )
    rule = test_db.get(ProjectAutomationRule, result["workflow_automation_id"])
    stored = rule.metadata_json["event_config"]
    assert stored["subscription_id"] == hook.id
    assert stored["runtime_workflow_definition"]["stage_mode"] == "dag"
    assert rule.parent_id == str(project.id)
    if family:
        assert rule.path == f"pr-webhook:{family}:{hook.id}"
    else:
        assert rule.path == f"event-rule:change_request.{event}:{hook.id}"
    if event == "checks_completed":
        assert stored["require_head_match"] is True
        assert stored["execution_target"] == "continue_binding"


def test_migrate_disabled_workflow_does_not_claim_webhooks(
    test_db, test_user, webhook_workflow
) -> None:
    project, hook, request = webhook_workflow
    hook.status = "disabled"
    request.automation.event_type = "change_request.checks_completed"
    request.automation.event_config = {"subscription_id": hook.id}
    request.automation.enabled = False
    result = project_automation_service.migrate_workflow(
        test_db, str(project.id), test_user.id, request
    )
    rule = test_db.get(ProjectAutomationRule, result["workflow_automation_id"])
    assert rule.status == "disabled" and not rule.path


@pytest.mark.parametrize(
    ("event", "config", "mode", "active"),
    [
        ("change_request.checks_completed", {}, "poll", True),
        ("change_request.checks_completed", {}, "webhook", False),
        (
            "change_request.checks_completed",
            {"execution_target": "create_issue"},
            "webhook",
            True,
        ),
        (
            "change_request.checks_failed",
            {"require_head_match": "true"},
            "webhook",
            True,
        ),
        (
            "change_request.checks_failed",
            {"excluded_check_apps": [""]},
            "webhook",
            True,
        ),
        (
            "change_request.merge_conflict",
            {"repositories": ["other/repo"]},
            "webhook",
            True,
        ),
        (
            "task.created",
            {"feedback_handoff": {"project_id": "2", "automation_id": "r"}},
            "webhook",
            True,
        ),
        ("task.created", {"feedback_handoff_grant": {}}, "webhook", True),
    ],
)
def test_migrate_workflow_preserves_dag_on_invalid_rule(
    test_db, test_user, webhook_workflow, event, config, mode, active
) -> None:
    project, hook, request = webhook_workflow
    hook.metadata_json = {**hook.metadata_json, "collection_mode": mode}
    hook.status = "active" if active else "disabled"
    test_db.commit()
    request.automation.event_type = event
    request.automation.event_config = {"subscription_id": hook.id, **config}
    with pytest.raises(HTTPException) as exc:
        project_automation_service.migrate_workflow(
            test_db, str(project.id), test_user.id, request
        )
    assert exc.value.status_code == 422
    assert test_db.query(ProjectAutomationRule).count() == 0
    assert project.version == request.project_version
    assert project.metadata_json["workflow_definition"]["stage_mode"] == "dag"
    assert "workflow_automation_id" not in project.metadata_json


def test_route_backfill_preserves_rules_and_does_not_infer_webhook_ownership(
    test_db, webhook_workflow
) -> None:
    project, hook, _ = webhook_workflow
    rules = [
        ProjectAutomationRule(
            cloud_project_id=project.id,
            status="enabled",
            metadata_json={
                "trigger_type": "event",
                "event_type": "change_request.checks_failed",
                "event_config": config,
            },
        )
        for config in (
            {"subscription_id": hook.id},
            {"subscription_id": int(hook.id)},
            {"subscription_id": 0},
            {"subscription_id": -1},
            {"subscription_id": True},
            {"subscription_id": 975.0},
            {"subscription_id": hook.id, "require_head_match": True},
            {},
        )
    ]
    test_db.add_all(rules)
    test_db.commit()
    before = [(r.version, r.updated_at, r.status, r.metadata_json) for r in rules]
    assert backfill.backfill_page(test_db, "", apply=False) == (None, 2)
    test_db.refresh(rules[0])
    assert not rules[0].parent_id and not rules[0].path

    assert backfill.backfill_page(test_db, "", apply=True) == (None, 2)
    test_db.commit()
    assert backfill.backfill_page(test_db, "", apply=True) == (None, 0)
    for rule in rules:
        test_db.refresh(rule)
    for rule in rules[:2]:
        assert rule.parent_id == project.id
        assert rule.path == f"event-rule:change_request.checks_failed:{hook.id}"
    assert all(not r.parent_id and not r.path for r in rules[2:])
    assert before == [
        (r.version, r.updated_at, r.status, r.metadata_json) for r in rules
    ]


def test_binding_backfill_survives_conflicts_and_isolates_failed_projects(
    test_db, monkeypatch
) -> None:
    monkeypatch.setattr(backfill, "_PAGE_SIZE", 2)
    monkeypatch.setattr(pr_index, "_PAGE_SIZE", 1)
    sessions = sessionmaker(
        bind=test_db.get_bind(), join_transaction_mode="create_savepoint"
    )
    request = {
        "provider": "github",
        "instance_url": "https://github.com",
        "repository": "Acme/App.git",
        "number": 7,
    }
    identity = project_change_request_binding_service.identity(request)
    # No rules. The second project's occupied key fails after marker reservation.
    for project in ("1", "2", "3", "4"):
        test_db.add(CloudProject(id=project))
        if project == "4":
            continue
        test_db.add(LoopItem(id=f"task-{project}", cloud_project_id=project))
        for suffix in ("a", "b"):
            test_db.add(
                LoopItemTaskBinding(
                    id=f"{project}-{suffix}",
                    cloud_project_id=project,
                    loop_item_id=f"task-{project}",
                    metadata_json={"change_requests": [request]},
                )
            )
    occupied = pr_index.index_key("2", identity)
    test_db.add(ProjectIncomingHook(id="other", public_id=occupied))
    test_db.commit()

    assert backfill.backfill_binding_indexes(sessions, apply=False) == (3, 0)
    assert test_db.query(LoopItemChangeRequestIndex).count() == 0
    assert backfill.backfill_binding_indexes(sessions, apply=True) == (2, 1)
    assert {
        row.cloud_project_id for row in test_db.query(LoopItemChangeRequestIndex)
    } == {"1", "3"}
    test_db.get(ProjectIncomingHook, "other").public_id = None
    test_db.commit()
    assert backfill.backfill_binding_indexes(sessions, apply=True) == (1, 0)

    for _ in range(2):
        with sessions() as db, pytest.raises(HTTPException) as rejected:
            project_change_request_binding_service.upsert(
                db,
                binding=db.get(LoopItemTaskBinding, "1-a"),
                values=ChangeRequestBindingInput(
                    provider="github",
                    url="https://github.com/acme/app/pull/7",
                    number=7,
                    source="runtime",
                ),
            )
        assert rejected.value.status_code == 409
        key = pr_index.index_key("1", identity)
        index = test_db.query(LoopItemChangeRequestIndex).filter_by(public_id=key).one()
        assert pr_index.owners(index) == {"1-a", "1-b"}
    assert backfill.backfill_binding_indexes(sessions, apply=False) == (0, 0)
    assert backfill.backfill_binding_indexes(sessions, apply=True) == (0, 0)
