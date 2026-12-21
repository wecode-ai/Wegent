"""Authorization, model matching, defaults, and Issue affinity contracts."""

import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.models.delivery import LoopItem
from app.models.kind import Kind
from app.models.user import User
from app.schemas.runner_routing import ExecutionPolicy, ModelPolicy, RunnerCatalog
from app.services.runner_routing import (
    bind_claimed_runner,
    claim_routing,
    issue_binding,
    resolve_routing,
)
from tests.services.test_loop_item_executions import _make_project
from tests.utils.collaboration import authorize_project_agent, authorize_resource


def _execution_stub(**kwargs):
    values = dict(
        agent_id="",
        team_id=None,
        execution_environment="local",
        execution_intent={},
        runtime_origin_context={},
        executor_owner_user_id=kwargs["assigner_user_id"],
        runtime_device_id="",
        execution_device_id="",
    )
    return SimpleNamespace(**{**values, **kwargs})


MODEL = {"runtime": "codex", "provider": "openai", "model_id": "model-x"}


@pytest.fixture
def routing_setup(test_db, monkeypatch):
    user = User(user_name="runner-owner", password_hash="test", preferences="{}")
    test_db.add(user)
    test_db.flush()
    project = _make_project(test_db, user, project_id="1000000000001")
    devices = []
    for name in ("first", "second"):
        device = Kind(
            kind="Device",
            name=name,
            namespace="default",
            user_id=user.id,
            is_active=True,
            json={
                "spec": {
                    "deviceType": "local",
                    "runnerCatalog": {
                        "models": [
                            {
                                **MODEL,
                                "label": "Model X",
                                "local_model_id": name + "-model",
                                "is_default": True,
                            }
                        ]
                    },
                }
            },
        )
        test_db.add(device)
        devices.append(device)
    issue = LoopItem(
        id="routing-issue", cloud_project_id=project.id, title="Route", metadata_json={}
    )
    test_db.add(issue)
    test_db.flush()
    for device in devices:
        authorize_resource(test_db, project, device)
    return user, devices, issue


@pytest.mark.parametrize(
    "value", [{"mode": "fixed"}, {"mode": "project_pool", "environment_id": "1"}]
)
def test_invalid_runner_policy(value):
    with pytest.raises(ValidationError):
        ExecutionPolicy.model_validate(value)


def test_fixed_model_requires_identity():
    with pytest.raises(ValidationError):
        ModelPolicy(mode="fixed")


def test_catalog_rejects_duplicate_model_identity():
    model = {**MODEL, "label": "X", "local_model_id": "x"}
    with pytest.raises(ValidationError):
        RunnerCatalog(models=[model, model])


@pytest.mark.parametrize(
    "reasoning",
    [
        {},
        {"default_reasoning_effort": None, "supported_reasoning_efforts": None},
        {"default_reasoning_effort": "low", "supported_reasoning_efforts": []},
        {
            "default_reasoning_effort": "high",
            "supported_reasoning_efforts": ["low", "high", "future-effort"],
        },
    ],
)
def test_catalog_preserves_optional_reasoning_metadata(reasoning):
    report = RunnerCatalog(
        runtimes=["codex"],
        models=[
            {**MODEL, "label": "Model X", "local_model_id": "native-x", **reasoning}
        ],
    )

    model = report.model_dump()["models"][0]
    assert model["default_reasoning_effort"] == reasoning.get(
        "default_reasoning_effort"
    )
    assert model["supported_reasoning_efforts"] == reasoning.get(
        "supported_reasoning_efforts"
    )


@pytest.mark.parametrize(
    "invalid",
    [
        {"default_reasoning_effort": 42},
        {"supported_reasoning_efforts": "high"},
        {"supported_reasoning_efforts": ["low", 42]},
        {"unknown_reasoning_field": "high"},
    ],
)
def test_catalog_rejects_invalid_reasoning_metadata_and_unknown_fields(invalid):
    with pytest.raises(ValidationError):
        RunnerCatalog(
            models=[{**MODEL, "label": "X", "local_model_id": "native-x", **invalid}]
        )


def resolve(db, user, issue, mode="project_pool", selection=None, **kwargs):
    return resolve_routing(
        db,
        config={
            "runtime": "codex",
            "execution_policy": {"mode": mode},
            "model_policy": {"mode": "fixed", "model": MODEL},
        },
        user_id=user.id,
        project_id="1000000000001",
        issue_id=issue.id,
        selection=selection,
        **kwargs,
    )


def test_pool_filters_by_provider_and_model(test_db, routing_setup):
    user, devices, issue = routing_setup
    devices[1].json = {
        "spec": {
            "runnerCatalog": {
                "models": [
                    {
                        **MODEL,
                        "provider": "another-provider",
                        "label": "Model X",
                        "local_model_id": "x",
                    }
                ]
            }
        }
    }
    result = resolve(test_db, user, issue)
    assert result.candidates == [devices[0]]


@pytest.mark.parametrize("automatic", [False, True])
def test_runner_choices_are_scoped_to_the_actor_and_target_project(
    test_db, routing_setup, automatic
):
    user, devices, issue = routing_setup
    other = User(user_name="other-runner-owner", password_hash="test", preferences="{}")
    test_db.add(other)
    test_db.flush()
    devices[1].user_id = other.id
    unrelated = _make_project(test_db, user, project_id="1000000000002")

    def device(name, owner_id, **spec):
        row = Kind(
            kind="Device",
            name=name,
            namespace="default",
            user_id=owner_id,
            is_active=True,
            json={"spec": {"deviceType": "local", **spec}},
        )
        test_db.add(row)
        test_db.flush()
        return row

    personal = device("personal", user.id)
    device("workspace-owned", user.id, workspaceOwnerId=str(unrelated.workspace_id))
    authorize_resource(test_db, unrelated, device("unrelated", other.id))

    with pytest.raises(HTTPException) as error:
        resolve_routing(
            test_db,
            config={
                "runtime": "claude_code",
                "execution_policy": {"mode": "user_select"},
                "model_policy": {"mode": "user_select"},
            },
            project_id=issue.cloud_project_id,
            issue_id=issue.id,
            user_id=user.id,
            selection=None,
            automatic=automatic,
        )
    choices = error.value.detail["runner_selection_request"]["environments"]
    expected = {str(row.id): True for row in devices}
    if not automatic:
        expected[str(personal.id)] = False
    assert {row["id"]: row["project_authorized"] for row in choices} == expected


def test_personal_default_does_not_pin_project_assignments(test_db, routing_setup):
    user, devices, issue = routing_setup
    user.preferences = json.dumps({"default_execution_target": devices[0].name})
    route = resolve(test_db, user, issue, "user_select")
    assert route.source == "project_pool"
    assert {row.id for row in route.candidates} == {row.id for row in devices}
    assert len(resolve(test_db, user, issue).candidates) == 2


def test_issue_binding_wins_over_changed_personal_default(test_db, routing_setup):
    user, devices, issue = routing_setup
    issue.metadata_json = {"runner_binding": {"environment_id": str(devices[0].id)}}
    user.preferences = json.dumps({"default_execution_target": devices[1].name})
    assert resolve(test_db, user, issue, "user_select").candidates == [devices[0]]


def test_automation_cannot_read_personal_default(test_db, routing_setup):
    user, devices, issue = routing_setup
    user.preferences = json.dumps({"default_execution_target": devices[0].name})
    with pytest.raises(HTTPException) as error:
        resolve(test_db, user, issue, "user_select", automatic=True)
    assert error.value.detail["error_code"] == "AUTOMATION_RUNNER_REQUIRED"


def test_fixed_model_cannot_be_overridden(test_db, routing_setup):
    user, _, issue = routing_setup
    with pytest.raises(HTTPException) as error:
        resolve(
            test_db, user, issue, selection={"model": {**MODEL, "model_id": "other"}}
        )
    assert error.value.detail["error_code"] == "RUNNER_MODEL_FIXED"


def test_claim_checks_binding_and_model_again(test_db, routing_setup):
    user, devices, issue = routing_setup
    selection = {"runner_routing": resolve(test_db, user, issue).snapshot()}
    execution = _execution_stub(
        runtime_selection=selection,
        execution_intent={"runtime_selection": selection},
        loop_item_id=issue.id,
        cloud_project_id="1000000000001",
        assigner_user_id=user.id,
    )
    assert claim_routing(test_db, execution, devices[0])
    bind_claimed_runner(test_db, execution, devices[0])
    assert not claim_routing(test_db, execution, devices[1])
    persisted = json.loads(execution.execution_payload)["runtime_selection"]
    assert persisted["model"] == "first-model"
    assert persisted["model_type"] == "runtime"
    assert persisted["model_options"] == {"runnerModelProvider": "openai"}


@pytest.mark.parametrize("environment_mode", ["fixed", "project_pool", "user_select"])
@pytest.mark.parametrize("model_mode", ["fixed", "user_select"])
def test_six_policy_combinations(test_db, routing_setup, environment_mode, model_mode):
    user, devices, issue = routing_setup
    policy = {"mode": environment_mode}
    selection = {"model": MODEL} if model_mode == "user_select" else {}
    if environment_mode == "fixed":
        policy["environment_id"] = str(devices[0].id)
    elif environment_mode == "user_select":
        selection["execution_policy"] = {
            "mode": "fixed",
            "environment_id": str(devices[0].id),
        }
    result = resolve_routing(
        test_db,
        config={
            "runtime": "codex",
            "execution_policy": policy,
            "model_policy": (
                {"mode": "fixed", "model": MODEL}
                if model_mode == "fixed"
                else {"mode": "user_select"}
            ),
        },
        project_id="1000000000001",
        issue_id=issue.id,
        user_id=user.id,
        selection=selection,
    )
    assert result.model.model_id == MODEL["model_id"]
    assert result.candidates


@pytest.mark.parametrize("mode", ["fixed", "project_pool"])
def test_deferred_agent_admits_native_model_only_with_fixed_execution_choice(
    test_db, routing_setup, mode
):
    user, devices, issue = routing_setup
    selected_policy = {"mode": mode}
    if mode == "fixed":
        selected_policy["environment_id"] = str(devices[0].id)
    kwargs = dict(
        config={
            "runtime": "codex",
            "execution_policy": {"mode": "user_select"},
            "model_policy": {"mode": "user_select"},
        },
        project_id="1000000000001",
        issue_id=issue.id,
        user_id=user.id,
        selection={
            "execution_policy": selected_policy,
            "model": {**MODEL, "source": "native"},
        },
    )
    if mode == "fixed":
        result = resolve_routing(test_db, **kwargs)
        assert [device.id for device in result.candidates] == [devices[0].id]
        assert result.source == "execution_selection"
    else:
        with pytest.raises(HTTPException) as failure:
            resolve_routing(test_db, **kwargs)
        assert failure.value.detail["error_code"] == "RUNNER_MODEL_UNAVAILABLE"


def test_revoked_project_access_blocks_claim(test_db, routing_setup, monkeypatch):
    user, devices, issue = routing_setup
    snapshot = resolve(test_db, user, issue).snapshot()

    def revoked(*args):
        raise HTTPException(403, "Access revoked")

    monkeypatch.setattr(
        "app.services.runner_routing.require_cloud_project_role", revoked
    )
    execution = _execution_stub(
        runtime_selection={"runner_routing": snapshot},
        loop_item_id=issue.id,
        cloud_project_id="1000000000001",
        assigner_user_id=user.id,
    )
    assert not claim_routing(test_db, execution, devices[0])
    assert not (issue.metadata_json or {}).get("runner_binding")


def test_model_removal_blocks_claim_without_binding_issue(test_db, routing_setup):
    user, devices, issue = routing_setup
    snapshot = resolve(test_db, user, issue).snapshot()
    devices[0].json = {"spec": {"runnerCatalog": {"models": []}}}
    execution = _execution_stub(
        runtime_selection={"runner_routing": snapshot},
        loop_item_id=issue.id,
        cloud_project_id="1000000000001",
        assigner_user_id=user.id,
    )
    assert not claim_routing(test_db, execution, devices[0])
    assert not (issue.metadata_json or {}).get("runner_binding")


def test_environment_model_never_resolves_user_credentials(mocker):
    from app.services.runtime_work_service import _runtime_model_override_values

    db = mocker.Mock()
    config, _, _ = _runtime_model_override_values(
        db=db,
        user_id=7,
        runtime="codex",
        model_id="native-id",
        model_type="runtime",
        model_options={"runnerModelProvider": "provider-a"},
    )
    assert config == {"model_id": "native-id", "model_provider": "provider-a"}
    db.query.assert_not_called()


@pytest.mark.parametrize("prepared_workspace", [True, False])
def test_cross_owner_claim_compiles_native_payload(
    test_db, test_user, test_admin_user, monkeypatch, prepared_workspace
):
    from app.services.loop_item_executions.service import loop_item_execution_service
    from app.services.runner_routing import save_catalog
    from tests.services.test_loop_item_executions import (
        _ensure_device,
        _make_bot,
        _make_item,
        _make_project,
    )

    project = _make_project(test_db, test_user)
    agent = _make_bot(test_db, project, test_user)
    issue = _make_item(test_db, project, test_user)
    runner = _ensure_device(test_db, test_admin_user, "shared-runner", "local")
    authorize_resource(test_db, project, runner)
    save_catalog(
        test_db,
        runner,
        RunnerCatalog(models=[{**MODEL, "label": "X", "local_model_id": "native-x"}]),
    )
    agent.device_id = ""
    agent.metadata_json = {
        **agent.metadata_json,
        "execution_policy": {"mode": "project_pool"},
        "model_policy": {"mode": "fixed", "model": MODEL},
    }
    project.metadata_json = (
        {
            "execution_environment": {
                "workspace_policy": "project",
                "devices": {
                    "shared-runner": {
                        "status": "ready",
                        "workspace_path": "/workspace/project",
                    }
                },
            }
        }
        if prepared_workspace
        else {}
    )
    test_db.flush()
    execution = loop_item_execution_service.create_for_assignment(
        test_db,
        loop_item_id=issue.id,
        cloud_project_id=str(project.id),
        agent=agent,
        assigner_user_id=test_user.id,
        environment="local",
        execution_device_id=None,
        priority="medium",
    )
    assert execution.status == "queued"
    claimed = loop_item_execution_service.claim_next_for_device(
        test_db,
        execution_device_id=runner.name,
        owner_user_id=runner.user_id,
        environment="local",
        runtime_instance_id="shared-instance",
    )
    assert claimed is not None
    assert claimed.executor_owner_user_id == test_admin_user.id
    assert issue_binding(test_db, issue.id) == str(runner.id)
    payload = loop_item_execution_service.build_executor_runtime_payload(
        test_db,
        execution=claimed,
        execution_target_id=runner.name,
        executor_device_id=runner.name,
    )
    assert payload["executionRequest"]["model_config"] == {
        "model_id": "native-x",
        "model_provider": "openai",
    }
    if prepared_workspace:
        assert payload["workspacePath"] == "/workspace/project"
        assert payload["standaloneChatWorkspace"] is False
        assert (
            payload["execution"]["environment"]["workspacePath"] == "/workspace/project"
        )
    else:
        assert payload["standaloneChatWorkspace"] is True
        assert payload.get("workspacePath") in (None, "")
        assert payload.get("execution") is None
        assert claimed.runtime_request.get("projectId") is None
    assert payload["modelType"] == "runtime"
    assert payload["executionRequest"]["user"]["id"] == test_user.id

    # A lost pull acknowledgement must not bypass a later authorization revocation.
    from app.models.resource_member import ResourceMember
    from app.services.loop_item_executions.service import (
        WeworkRuntimeConfigurationError,
    )

    source = (
        test_db.query(ResourceMember)
        .filter_by(
            resource_type="Device",
            resource_id=runner.id,
            entity_type="workspace",
            entity_id=str(project.workspace_id),
        )
        .one()
    )
    source.status = "rejected"
    test_db.flush()
    with pytest.raises(
        WeworkRuntimeConfigurationError, match="RUNNER_CONFIGURATION_CONFLICT"
    ):
        loop_item_execution_service.build_executor_runtime_payload(
            test_db,
            execution=claimed,
            execution_target_id=runner.name,
            executor_device_id=runner.name,
        )


def test_two_concurrent_first_claims_bind_only_one_environment(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    from app.db.base import Base

    engine = create_engine(
        f"sqlite:///{tmp_path / 'claims.sqlite'}", connect_args={"timeout": 10}
    )
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        owner = User(user_name="concurrent-owner", password_hash="test")
        db.add(owner)
        db.flush()
        runners = [
            Kind(
                kind="Device",
                name=f"runner-{index}",
                namespace="default",
                user_id=owner.id,
                is_active=True,
                json={
                    "spec": {
                        "runnerCatalog": {
                            "models": [{**MODEL, "label": "X", "local_model_id": "x"}]
                        }
                    }
                },
            )
            for index in range(2)
        ]
        db.add_all(runners)
        project = _make_project(db, owner, project_id="1000000000001")
        issue = LoopItem(
            id="concurrent-issue",
            cloud_project_id=project.id,
            title="Issue",
            metadata_json={},
        )
        db.add(issue)
        db.flush()
        for runner in runners:
            authorize_resource(db, project, runner)
        ids, owner_id = [runner.id for runner in runners], owner.id
        db.commit()
    monkeypatch.setattr(
        "app.services.runner_routing.project_environment_ids", lambda *_: set(ids)
    )
    barrier = Barrier(2)

    def claim(device_id):
        with Session(engine) as db:
            runner = db.get(Kind, device_id)
            execution = _execution_stub(
                loop_item_id="concurrent-issue",
                cloud_project_id="1000000000001",
                assigner_user_id=owner_id,
                runtime_selection={
                    "runner_routing": {
                        "execution_policy": {"mode": "project_pool"},
                        "model": MODEL,
                    }
                },
            )
            barrier.wait(timeout=5)
            accepted = claim_routing(db, execution, runner)
            db.commit()
            return accepted

    with ThreadPoolExecutor(max_workers=2) as pool:
        result = list(pool.map(claim, ids))
    assert result.count(True) == 1
    with Session(engine) as db:
        assert issue_binding(db, "concurrent-issue") in {str(id) for id in ids}
    engine.dispose()


def test_group_routes_require_one_runner_for_every_member(test_db, routing_setup):
    from app.models.delivery import ProjectChatAgent
    from app.services.runner_routing import eligible_runner, resolve_group_routing

    user, devices, issue = routing_setup
    other_model = {**MODEL, "model_id": "model-y"}
    devices[1].json = {
        "spec": {
            "runnerCatalog": {
                "models": [
                    {**model, "label": "Model", "local_model_id": model["model_id"]}
                    for model in [MODEL, other_model]
                ]
            }
        }
    }
    agents = []
    for index, model in enumerate([MODEL, other_model]):
        agent = ProjectChatAgent(
            id=f"group-member-{index}",
            cloud_project_id="1000000000001",
            name=f"Member {index}",
            status="active",
            created_by_user_id=user.id,
            metadata_json={
                "runtime": "codex",
                "execution_policy": {"mode": "project_pool"},
                "model_policy": {"mode": "fixed", "model": model},
            },
        )
        authorize_project_agent(test_db, agent)
        agents.append(agent)
        test_db.add(agent)
    test_db.flush()
    group = {
        "leader": {"kind": "agent", "id": agents[0].id},
        "members": [{"kind": "agent", "id": agents[1].id}],
    }
    routes = resolve_group_routing(
        test_db,
        group=group,
        project_id="1000000000001",
        issue_id=issue.id,
        user_id=user.id,
        selection=None,
        automatic=True,
    )
    run = _execution_stub(
        runtime_selection={
            "runner_routing": routes[agents[0].id],
            "group_runner_requirements": routes,
        },
        loop_item_id=issue.id,
        cloud_project_id="1000000000001",
        assigner_user_id=user.id,
    )
    assert not eligible_runner(test_db, run, devices[0])
    assert eligible_runner(test_db, run, devices[1])
    original = agents[1].metadata_json
    agents[1].metadata_json = {
        **original,
        "runtime": "claude_code",
        "model_policy": {"mode": "user_select"},
    }
    test_db.flush()
    with pytest.raises(HTTPException) as mismatch:
        resolve_group_routing(
            test_db,
            group=group,
            project_id="1000000000001",
            issue_id=issue.id,
            user_id=user.id,
            selection={"model": MODEL},
        )
    detail = mismatch.value.detail
    assert detail["error_code"] == "RUNNER_RUNTIME_MISMATCH"
    assert detail["routing_context"]["agent_id"] == agents[1].id
    assert "codex" in detail["message"] and "claude_code" in detail["message"]
    agents[1].metadata_json = original
    test_db.flush()
    issue.metadata_json = {"runner_binding": {"environment_id": str(devices[0].id)}}
    with pytest.raises(HTTPException) as error:
        resolve_group_routing(
            test_db,
            group=group,
            project_id="1000000000001",
            issue_id=issue.id,
            user_id=user.id,
            selection=None,
        )
    assert error.value.detail["error_code"] == "RUNNER_MODEL_UNAVAILABLE"


def test_routed_approval_preserves_deferred_claim(test_db, test_user, monkeypatch):
    from app.services.loop_item_executions.service import loop_item_execution_service
    from app.services.runner_routing import save_catalog
    from tests.services.test_loop_item_executions import (
        _ensure_device,
        _make_bot,
        _make_item,
        _make_project,
    )

    project = _make_project(test_db, test_user)
    agent = _make_bot(test_db, project, test_user, mode="manual_approval")
    issue = _make_item(test_db, project, test_user)
    runner = _ensure_device(test_db, test_user, "approval-runner", "local")
    authorize_resource(test_db, project, runner)
    save_catalog(
        test_db,
        runner,
        RunnerCatalog(models=[{**MODEL, "label": "Model", "local_model_id": "native"}]),
    )
    agent.metadata_json = {
        **agent.metadata_json,
        "execution_policy": {"mode": "project_pool"},
        "model_policy": {"mode": "fixed", "model": MODEL},
    }
    monkeypatch.setattr(
        "app.services.runner_routing.project_environment_ids", lambda *_: {runner.id}
    )
    execution = loop_item_execution_service.create_for_assignment(
        test_db,
        loop_item_id=issue.id,
        cloud_project_id=str(project.id),
        agent=agent,
        assigner_user_id=test_user.id,
        environment="local",
        execution_device_id=None,
        priority="medium",
    )
    assert execution.status == "pending_approval"
    approved = loop_item_execution_service.approve(
        test_db, execution_id=execution.id, user_id=test_user.id
    )
    assert approved.status == "queued"
    assert not (issue.metadata_json or {}).get("runner_binding")


def test_group_automation_keeps_run_identity_and_assignment_snapshot(
    test_db, test_user, monkeypatch
):
    from app.services.collaboration_group_execution import (
        collaboration_group_snapshot_for_dispatch,
        dispatch_collaboration_group_assignment,
    )
    from app.services.loop_item_executions.service import loop_item_execution_service
    from app.services.runner_routing import save_catalog
    from tests.services.test_loop_item_executions import (
        _ensure_device,
        _make_bot,
        _make_item,
        _make_project,
    )

    project = _make_project(test_db, test_user)
    agent = _make_bot(test_db, project, test_user)
    issue = _make_item(test_db, project, test_user)
    runner = _ensure_device(test_db, test_user, "group-runner", "local")
    authorize_resource(test_db, project, runner)
    save_catalog(
        test_db,
        runner,
        RunnerCatalog(models=[{**MODEL, "label": "Model", "local_model_id": "native"}]),
    )
    agent.metadata_json = {
        **agent.metadata_json,
        "system_prompt": "Configured template coordinator instructions.",
        "execution_policy": {"mode": "project_pool"},
        "model_policy": {"mode": "fixed", "model": MODEL},
    }
    group = {
        "id": "group",
        "name": "Group",
        "leader": {"kind": "agent", "id": agent.id},
        "members": [],
    }
    from app.models.resource_member import ResourceMember

    record = Kind(
        kind="CollaborationGroup",
        name="Group",
        namespace=f"projects/{project.id}",
        user_id=test_user.id,
        is_active=True,
        json={"spec": group},
    )
    test_db.add(record)
    test_db.flush()
    group["id"] = str(record.id)
    test_db.add(
        ResourceMember.create(
            resource_type="CollaborationGroup",
            resource_id=record.id,
            entity_type="project",
            entity_id=str(project.id),
            role="Developer",
            status="approved",
        )
    )
    test_db.flush()
    issue.metadata_json = {
        "collaboration_group": group,
        "collaboration_group_assignment_key": "assignment",
    }
    monkeypatch.setattr(
        "app.services.runner_routing.project_environment_ids", lambda *_: {runner.id}
    )
    execution = dispatch_collaboration_group_assignment(
        test_db,
        item=issue,
        user_id=test_user.id,
        group=group,
        automatic=True,
        automation_context={"run_id": "automation-run"},
    )
    assert (
        "Configured template coordinator instructions."
        in execution.runtime_origin_context["system_prompt"]
    )
    assert (
        "Do not execute member work"
        in execution.runtime_origin_context["system_prompt"]
    )
    assert execution.automation_run_id == "automation-run"
    assert (
        collaboration_group_snapshot_for_dispatch(item=issue, execution=execution)
        == group
    )
    assert execution.runtime_selection["runner_routing"]["model"] == MODEL
    claimed = loop_item_execution_service.claim_next_for_device(
        test_db,
        execution_device_id=runner.name,
        environment="local",
        runtime_instance_id="instance",
        owner_user_id=test_user.id,
    )
    assert claimed.id == execution.id


@pytest.mark.asyncio
async def test_queue_explains_offline_capacity_and_revoked_model(
    test_db, routing_setup, monkeypatch
):
    from app.models.loop_item_execution import LoopItemExecution
    from app.services.runner_catalog import annotate_queue

    user, devices, issue = routing_setup
    snapshot = resolve(test_db, user, issue).snapshot()
    run = LoopItemExecution(
        loop_item_id=issue.id,
        cloud_project_id="1000000000001",
        assigner_user_id=user.id,
        executor_owner_user_id=user.id,
        status="queued",
        execution_payload=json.dumps(
            {"runtime_selection": {"runner_routing": snapshot}}
        ),
    )
    test_db.add(run)
    test_db.flush()
    executions = {run.id: run}

    async def offline(devices):
        return {device.id: "offline" for device in devices}

    monkeypatch.setattr(
        "app.services.runner_catalog.execution_environment_statuses", offline
    )
    rows = [{"id": run.id}]
    await annotate_queue(test_db, rows, executions)
    assert rows[0]["waiting_runtime_reason"].startswith("RUNNER_OFFLINE:")

    async def online(devices):
        return {device.id: "online" for device in devices}

    monkeypatch.setattr(
        "app.services.runner_catalog.execution_environment_statuses", online
    )
    rows = [{"id": run.id}]
    await annotate_queue(test_db, rows, executions)
    assert rows[0]["waiting_runtime_reason"].startswith("RUNNER_BUSY:")
    for device in devices:
        device.json = {"spec": {"runnerCatalog": {"models": []}}}
    rows = [{"id": run.id}]
    await annotate_queue(test_db, rows, executions)
    assert rows[0]["error_message"].startswith("RUNNER_CONFIGURATION_CONFLICT:")


@pytest.mark.parametrize("policy_mode", ["fixed", "project_pool"])
def test_role_downgrade_prevents_queued_execution_claim(
    test_db, test_admin_user, routing_setup, monkeypatch, policy_mode
):
    from app.models.resource_member import ResourceMember
    from app.schemas.base_role import BaseRole
    from app.services.cloud_projects.access import require_cloud_project_role
    from tests.services.test_loop_item_executions import _make_project

    user, devices, issue = routing_setup
    project = _make_project(test_db, test_admin_user)
    issue.cloud_project_id = project.id
    for device in devices:
        authorize_resource(test_db, project, device)
    grant = ResourceMember(
        resource_type="CloudProject",
        resource_id=project.id,
        entity_type="user",
        entity_id=str(user.id),
        role=BaseRole.Developer.value,
        status="approved",
    )
    test_db.add(grant)
    if policy_mode == "fixed":
        test_db.query(ResourceMember).filter(
            ResourceMember.resource_type == "Device",
            ResourceMember.resource_id.in_([device.id for device in devices]),
        ).delete(synchronize_session=False)
    test_db.flush()
    monkeypatch.setattr(
        "app.services.runner_routing.require_cloud_project_role",
        require_cloud_project_role,
    )
    kwargs = dict(
        config={
            "runtime": "codex",
            "execution_policy": {
                "mode": policy_mode,
                **(
                    {"environment_id": str(devices[0].id)}
                    if policy_mode == "fixed"
                    else {}
                ),
            },
            "model_policy": {"mode": "fixed", "model": MODEL},
        },
        project_id=str(project.id),
        issue_id=issue.id,
        user_id=user.id,
        selection=None,
    )
    route = resolve_routing(test_db, **kwargs)
    grant.role = BaseRole.Viewer.value
    test_db.flush()
    with pytest.raises(HTTPException) as error:
        resolve_routing(test_db, **kwargs)
    assert error.value.detail["error_code"] == "RUNNER_PROJECT_ACCESS_REVOKED"
    execution = _execution_stub(
        runtime_selection={"runner_routing": route.snapshot()},
        loop_item_id=issue.id,
        cloud_project_id=str(project.id),
        assigner_user_id=user.id,
    )
    assert not claim_routing(test_db, execution, devices[0])
    assert not (issue.metadata_json or {}).get("runner_binding")


@pytest.mark.parametrize(
    "metadata",
    [None, {"tags": ["keep"], "content_revision": 7}, {"runner_binding": None}],
)
def test_claim_writes_binding_to_metadata_and_rollback_discards_it(
    test_db, routing_setup, metadata
):
    user, devices, issue = routing_setup
    issue.metadata_json = metadata
    test_db.commit()
    snapshot = resolve(test_db, user, issue).snapshot()
    execution = _execution_stub(
        loop_item_id=issue.id,
        cloud_project_id="1000000000001",
        assigner_user_id=user.id,
        runtime_selection={"runner_routing": snapshot},
    )

    assert claim_routing(test_db, execution, devices[0])
    assert issue.metadata_json == {
        **(metadata or {}),
        "runner_binding": {"environment_id": str(devices[0].id)},
    }
    test_db.rollback()
    test_db.refresh(issue)
    assert issue.metadata_json == metadata


def test_historical_aliases_resolve_without_rewriting_the_issue(test_db, routing_setup):
    from app.models.delivery import LoopItemTaskBinding
    from app.models.loop_item_execution import LoopItemExecution

    user, devices, issue = routing_setup
    alias = devices[0].name
    test_db.add(
        LoopItemExecution(
            loop_item_id=issue.id,
            executor_owner_user_id=user.id,
            runtime_device_id=alias,
            status="completed",
        )
    )
    test_db.add(
        LoopItemTaskBinding(
            loop_item_id=issue.id,
            device_id=alias,
            task_user_id=user.id,
            task_id="historical-session",
        )
    )
    test_db.flush()
    original = dict(issue.metadata_json)

    assert issue_binding(test_db, issue.id) == str(devices[0].id)
    assert issue.metadata_json == original
    user.preferences = json.dumps({"default_execution_target": devices[1].name})
    assert resolve(test_db, user, issue, "user_select").candidates == [devices[0]]


@pytest.mark.parametrize("aliases", [("first", "second"), ("missing-runner",)])
def test_conflicting_or_unresolved_history_requires_configuration(
    test_db, routing_setup, aliases
):
    from app.models.loop_item_execution import LoopItemExecution

    user, devices, issue = routing_setup
    for alias in aliases:
        test_db.add(
            LoopItemExecution(
                loop_item_id=issue.id,
                executor_owner_user_id=user.id,
                runtime_device_id=alias,
                status="completed",
            )
        )
    test_db.flush()
    user.preferences = json.dumps({"default_execution_target": devices[0].name})
    with pytest.raises(HTTPException) as error:
        resolve(test_db, user, issue, "user_select")
    assert error.value.detail["error_code"] == "ISSUE_RUNNER_CONFIGURATION_REQUIRED"
    assert not issue.metadata_json.get("runner_binding")


def test_stale_content_writer_preserves_committed_binding(tmp_path):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    from app.db.base import Base

    engine = create_engine(f"sqlite:///{tmp_path / 'metadata.sqlite'}")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        db.add(
            LoopItem(
                id="stale-issue", title="Issue", metadata_json={"tags": ["original"]}
            )
        )
        db.commit()
    with Session(engine) as content_db, Session(engine) as claim_db:
        stale = content_db.get(LoopItem, "stale-issue")
        bound = claim_db.get(LoopItem, "stale-issue")
        bound.metadata_json = {
            **bound.metadata_json,
            "runner_binding": {"environment_id": "42"},
        }
        claim_db.commit()
        stale.metadata_json = {**stale.metadata_json, "tags": ["edited"]}
        content_db.commit()
    with Session(engine) as db:
        assert db.get(LoopItem, "stale-issue").metadata_json == {
            "tags": ["edited"],
            "runner_binding": {"environment_id": "42"},
        }
    engine.dispose()


@pytest.mark.parametrize("mode", ["fixed", "project_pool", "user_select"])
def test_cp12_automatic_routing_requires_current_project_resource_grants(
    test_db, routing_setup, mode
):
    from app.models.resource_member import ResourceMember

    user, devices, issue = routing_setup
    test_db.query(ResourceMember).filter_by(
        resource_type="Device", entity_type="workspace"
    ).delete()
    test_db.flush()
    policy = {"mode": mode}
    selection = None
    if mode == "fixed":
        policy["environment_id"] = str(devices[0].id)
    elif mode == "user_select":
        selection = {
            "execution_policy": {"mode": "fixed", "environment_id": str(devices[0].id)}
        }
    with pytest.raises(HTTPException):
        resolve_routing(
            test_db,
            config={
                "runtime": "codex",
                "execution_policy": policy,
                "model_policy": {"mode": "fixed", "model": MODEL},
            },
            user_id=user.id,
            project_id=issue.cloud_project_id,
            issue_id=issue.id,
            selection=selection,
            automatic=True,
        )


def test_catalog_report_preserves_device_config_updated_after_loading(
    test_db, routing_setup
):
    from app.services.runner_routing import save_catalog

    user, devices, _ = routing_setup
    device = devices[0]
    cloud_config = {"sandboxId": "managed-sandbox", "deviceId": device.name}
    latest = {
        **device.json,
        "spec": {**device.json["spec"], "cloudConfig": cloud_config},
    }
    test_db.query(Kind).filter(
        Kind.id == device.id,
        Kind.user_id == user.id,
        Kind.namespace == "default",
    ).update({Kind.json: latest}, synchronize_session=False)
    assert "cloudConfig" not in device.json["spec"]

    report = RunnerCatalog(
        models=[
            {
                **MODEL,
                "label": "Updated model",
                "local_model_id": "updated-native",
                "default_reasoning_effort": "high",
                "supported_reasoning_efforts": ["low", "high"],
            }
        ]
    )
    save_catalog(test_db, device, report)
    test_db.expire(device, ["json"])

    assert device.json["spec"]["cloudConfig"] == cloud_config
    assert device.json["spec"]["runnerCatalog"] == report.model_dump()


CLOUD_MODEL = {
    "runtime": "codex",
    "provider": "openai-responses",
    "model_id": "hidden-cloud",
    "source": "cloud",
    "cloud_model": {
        "name": "hidden-cloud",
        "type": "public",
        "namespace": "default",
        "resource_user_id": 0,
    },
}


def _saved_cloud_selection(devices):
    return {
        "execution_policy": {"mode": "fixed", "environment_id": str(devices[0].id)},
        "model": CLOUD_MODEL,
    }


def _resolve_saved_cloud_selection(
    test_db, user, issue, devices, monkeypatch, **kwargs
):
    calls = []

    def require_cloud_model(
        db, user_id, model, *, allow_hidden=False, model_binding=None
    ):
        assert model_binding is None
        calls.append(allow_hidden)
        return {
            "weworkCloudModelNamespace": "default",
            "weworkCloudModelResourceUserId": "0",
        }

    monkeypatch.setattr(
        "app.services.runner_cloud_models.require_cloud_model", require_cloud_model
    )
    result = resolve_routing(
        test_db,
        config={
            "runtime": "codex",
            "execution_policy": {"mode": "user_select"},
            "model_policy": {"mode": "user_select"},
        },
        user_id=user.id,
        project_id=issue.cloud_project_id,
        issue_id=issue.id,
        selection=_saved_cloud_selection(devices),
        **kwargs,
    )
    return result, calls


def test_saved_user_selection_executes_a_hidden_cloud_model(
    test_db, routing_setup, monkeypatch
):
    user, devices, issue = routing_setup

    result, calls = _resolve_saved_cloud_selection(
        test_db, user, issue, devices, monkeypatch, allow_hidden_models=True
    )

    assert calls == [True]
    assert result.model.model_id == "hidden-cloud"


def test_new_user_selection_still_requires_the_visible_catalog(
    test_db, routing_setup, monkeypatch
):
    user, devices, issue = routing_setup

    _, calls = _resolve_saved_cloud_selection(
        test_db, user, issue, devices, monkeypatch
    )

    assert calls == [False]


def test_acp_catalog_models_keep_instance_identity_through_materialization():
    from app.services.runner_cloud_models import execution_model_values

    rows = [
        {
            "runtime": "acp",
            "provider": instance_id,
            "provider_instance_id": instance_id,
            "model_id": "model/shared",
            "local_model_id": "model/shared",
            "label": "Local model",
            "is_default": True,
        }
        for instance_id in ("antigravity", "acp-other")
    ]
    catalog = RunnerCatalog.model_validate({"runtimes": ["acp"], "models": rows})
    device = SimpleNamespace(json={"spec": {"runnerCatalog": catalog.model_dump()}})

    model_id, model_type, options, _ = execution_model_values(
        None, 1, device, catalog.models[1]
    )

    assert model_id == "model/shared"
    assert model_type == "runtime"
    assert options == {
        "runnerModelProvider": "acp-other",
        "providerInstanceId": "acp-other",
    }


@pytest.mark.parametrize("group", [False, True])
def test_project_offers_follow_only_live_agent_grants(test_db, routing_setup, group):
    import jwt

    from app.core.config import settings
    from app.core.session_token import is_user_session_payload
    from app.models.delivery import CloudProject, ProjectChatAgent
    from app.models.namespace import Namespace
    from app.models.resource_member import ResourceMember
    from app.schemas.runtime_work import RuntimeTaskCreateRequest
    from app.services.project_runner_grants import (
        checked_offers,
        project_model_options,
        resolve_execution_device,
    )
    from app.services.runner_routing import execution_device_authorized
    from tests.services.test_runtime_work_service import _codex_provider_model

    user, devices, issue = routing_setup
    project = test_db.get(CloudProject, issue.cloud_project_id)
    owner = User(user_name="resource-owner", password_hash="test", preferences="{}")
    test_db.add(owner)
    test_db.flush()

    def resource(kind):
        return Kind(
            kind=kind,
            name=f"personal-{kind}",
            namespace="default",
            user_id=owner.id,
            is_active=True,
            json=devices[0].json if kind == "Device" else {},
        )

    device, team = map(resource, ("Device", "Team"))
    model = _codex_provider_model(
        test_db, owner.id, name="offered-model", api_model_id="gpt-test"
    )
    model.json = {
        **model.json,
        "spec": {**model.json["spec"], "isWeworkAvailable": True, "modelType": "llm"},
    }
    if group:
        ns = Namespace(
            name="my-group", owner_user_id=user.id, level="group", is_active=True
        )
        test_db.add(ns)
        test_db.flush()
        membership = ResourceMember.create(
            resource_type="Namespace",
            resource_id=ns.id,
            entity_type="user",
            entity_id=str(owner.id),
            role="Owner",
            status="approved",
            invited_by_user_id=user.id,
        )
        test_db.add(membership)
        device.namespace = team.namespace = model.namespace = ns.name
        device.user_id = model.user_id = user.id
        model.json = {
            **model.json,
            "metadata": {"name": model.name, "namespace": ns.name},
        }
    test_db.add_all([device, team])
    test_db.flush()
    authorize_resource(test_db, project, team)
    agent = ProjectChatAgent(
        id="project-bound",
        cloud_project_id=project.id,
        name="bound",
        status="active",
        created_by_user_id=owner.id,
        metadata_json={"wegent_team_id": team.id},
    )
    authorize_project_agent(test_db, agent)

    def grant(kind, target, entity, key):
        row = ResourceMember.create(
            resource_type=f"CollaborationAgent{kind}",
            resource_id=target.id,
            entity_type=entity,
            entity_id=str(key),
            role="Developer",
            status="approved",
            invited_by_user_id=owner.id,
        )
        test_db.add(row)
        test_db.flush()
        return row

    parent = grant("", team, "user", user.id)
    device_grant = grant("Device", device, "agent_grant", parent.id)
    model_grant = grant("Model", model, "agent_grant", parent.id)
    config = {
        "runtime": "codex",
        "execution_policy": {"mode": "user_select"},
        "model_policy": {"mode": "user_select"},
    }

    def run(*, automatic=False, selection=None):
        return resolve_routing(
            test_db,
            config=config,
            project_id=project.id,
            agent_id=agent.id,
            user_id=user.id,
            issue_id=issue.id,
            selection=selection or {},
            automatic=automatic,
        )

    def assert_project_choices() -> None:
        with pytest.raises(HTTPException) as error:
            run()
        assert error.value.detail["error_code"] == "RUNNER_MODEL_REQUIRED"
        picker = error.value.detail["runner_selection_request"]
        assert picker["execution_policy"] == {"mode": "user_select"}
        assert not picker["cloud_only"]
        assert {
            row["id"] for row in picker["environments"] if row["project_authorized"]
        } == {str(row.id) for row in devices}
        route = run(selection={"model": MODEL})
        assert route.source == "project_pool"
        assert {row.id for row in route.candidates} == {row.id for row in devices}
        assert route.model.model_id == MODEL["model_id"]

    assert_project_choices()
    parent.entity_type = "project"
    parent.entity_id = project.id
    test_db.flush()
    assert run().candidates == [device]
    agent.metadata_json = {**agent.metadata_json, "authorization_version": 3}
    test_db.flush()
    # A v2 space share cannot substitute for the exact v3 installation.
    assert_project_choices()
    definition = ResourceMember.create(
        resource_type="Team",
        resource_id=team.id,
        entity_type="project",
        entity_id=project.id,
        role="Developer",
        status="approved",
        invited_by_user_id=owner.id,
    )
    test_db.add(definition)
    test_db.flush()
    assert run().candidates == [device]
    definition.status = "rejected"
    test_db.flush()
    assert_project_choices()
    agent.metadata_json = {**agent.metadata_json, "authorization_version": 2}
    test_db.flush()
    route = run()
    assert route.candidates == [device]
    execution = _execution_stub(
        agent_id=agent.id,
        cloud_project_id=project.id,
        assigner_user_id=user.id,
        runtime_selection={"runner_routing": route.snapshot()},
    )
    assert execution_device_authorized(test_db, execution, device)
    assert (
        resolve_execution_device(
            test_db, execution, user_id=device.user_id, device_id=device.name
        )
        is device
    )
    if group:
        membership.role = "Developer"
        test_db.flush()
        assert not execution_device_authorized(test_db, execution, device)
        ns.owner_user_id = owner.id
        test_db.flush()
        assert execution_device_authorized(test_db, execution, device)
        membership.status = "rejected"
        test_db.flush()
        # Namespace ownership independently authorizes the project grant.
        # The project grant can be used even without general Model access.
        assert execution_device_authorized(test_db, execution, device)
        from app.services.llm_proxy_service import _validate_model_access

        with pytest.raises(HTTPException) as error:
            _validate_model_access(test_db, owner, "group", ns.name, model.user_id)
        assert error.value.status_code == 403
        assert run().snapshot()["project_model_offer"] == str(model_grant.id)
        membership.status = "approved"
        device.namespace = "default"
        test_db.flush()
        assert not execution_device_authorized(test_db, execution, device)
        device.namespace = ns.name
        ns.owner_user_id = user.id
        membership.role = "Owner"
        test_db.flush()
    request = RuntimeTaskCreateRequest(
        runtime="codex",
        message="run",
        cloudProjectId=project.id,
        modelId=model.name,
        modelType="group" if group else "user",
        modelOptions={
            "weworkCloudModelNamespace": model.namespace,
            "weworkCloudModelResourceUserId": str(model.user_id),
        },
    )
    gateway = project_model_options(test_db, execution, request)["project_model_config"]
    claims = jwt.decode(
        gateway["api_key"], settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
    )
    assert claims["scope"] == "model:inference"
    assert claims["model_kind_id"] == model.id
    assert claims["project_model_grant"] == model_grant.id
    assert not is_user_session_payload(claims)
    assert "sk-test" not in str(gateway)
    assert "api_key" not in str(execution.runtime_selection)
    with pytest.raises(HTTPException):
        project_model_options(
            test_db, execution, request.model_copy(update={"model_id": "other"})
        )
    from sqlalchemy import event

    calls = []

    def count(*args):
        calls.append(1)

    routes = [(agent.id, route.snapshot())]
    for index in range(7):
        other = ProjectChatAgent(
            id=f"project-member-{index}",
            cloud_project_id=project.id,
            name=f"member-{index}",
            created_by_user_id=owner.id,
            metadata_json={"wegent_team_id": str(team.id)},
        )
        authorize_project_agent(test_db, other)
        routes.append((other.id, route.snapshot()))
    connection = test_db.connection()
    event.listen(connection, "before_cursor_execute", count)
    try:
        for size in (1, 8):
            calls.clear()
            assert len(checked_offers(test_db, project.id, routes[:size])) == size
            assert len(calls) == 1
    finally:
        event.remove(connection, "before_cursor_execute", count)
    for key in ("project_device_offer", "project_model_offer"):
        snapshot = execution.runtime_selection["runner_routing"]
        original = snapshot[key]
        snapshot[key] = "000" + original
        assert not execution_device_authorized(test_db, execution, device)
        snapshot[key] = original
    for row in (agent, parent, model_grant, device_grant):
        previous = row.status
        row.status = "rejected"
        test_db.flush()
        assert not execution_device_authorized(test_db, execution, device)
        row.status = previous
        test_db.flush()
    model_grant.status = "rejected"
    test_db.flush()
    with pytest.raises(HTTPException) as error:
        run()
    assert error.value.detail["error_code"] == "RUNNER_MODEL_REQUIRED"

    picker = error.value.detail["runner_selection_request"]
    assert picker["cloud_only"]
    assert [env["id"] for env in picker["environments"]] == [str(device.id)]
    assert picker["environments"][0]["models"] == []
    assert "codex" in picker["environments"][0]["runtimes"]
    model_grant.status = "approved"
    device_grant.status = "rejected"
    test_db.flush()
    route = run()
    assert route.source == "project_pool"
    assert {row.id for row in route.candidates} == {row.id for row in devices}
    assert route.model.model_id == model.name
    with pytest.raises(HTTPException) as error:
        run(automatic=True)
    picker = error.value.detail["runner_selection_request"]
    assert picker["model_policy"]["model"]["model_id"] == model.name
    assert [item["name"] for item in picker["cloud_models"]] == [model.name]
    assert "sk-test" not in str(picker)
