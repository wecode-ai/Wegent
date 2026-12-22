# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import json
import uuid
from contextlib import contextmanager
from threading import Event, get_ident
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import event
from sqlalchemy.dialects import mysql
from sqlalchemy.orm import Session

from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemTaskBinding,
    ProjectChatAgent,
    loop_datetime_value_is_unset,
)
from app.models.kind import Kind
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.services.loop_item_executions.profile import WeworkExecutionProfileError
from app.services.loop_item_executions.service import loop_item_execution_service
from tests.utils.collaboration import (
    authorize_project,
    authorize_project_agent,
    authorize_resource,
)

pytestmark = pytest.mark.usefixtures("python_reference_routes")


def _make_execution(db: Session, user: User):
    public_id = str(uuid.uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key=f"PULL{uuid.uuid4().hex[:6].upper()}",
        name="Pull project",
        description="",
        created_by_user_id=user.id,
        storage_prefix=f"projects/{public_id}",
        metadata_json={},
    )
    authorize_project(db, project)
    db.add(project)
    db.commit()
    agent = ProjectChatAgent(
        id=f"B{uuid.uuid4().hex[:10]}",
        cloud_project_id=project.id,
        title="Pull Bot",
        name="Pull Bot",
        status="active",
        created_by_user_id=user.id,
        device_id="cloud-device",
        metadata_json={
            "runtime": "codex",
            "model": "test-model",
            "execution_mode": "auto",
            "execution_environment": "cloud",
        },
    )
    authorize_project_agent(db, agent)
    item = LoopItem(
        id=f"T{uuid.uuid4().hex[:10]}",
        cloud_project_id=project.id,
        title="Run me",
        description="Build the calculator.",
        status="inbox",
        created_by_user_id=user.id,
        metadata_json={},
    )
    db.add_all([agent, item])
    db.add(
        Kind(
            kind="Device",
            name="cloud-device",
            namespace="default",
            user_id=user.id,
            is_active=True,
            json={"spec": {"deviceType": "cloud"}},
        )
    )
    db.flush()
    authorize_resource(
        db,
        project,
        db.query(Kind)
        .filter_by(
            kind="Device", name="cloud-device", namespace="default", user_id=user.id
        )
        .one(),
    )
    db.commit()
    execution = loop_item_execution_service.create_for_assignment(
        db,
        loop_item_id=item.id,
        cloud_project_id=item.cloud_project_id,
        agent=agent,
        assigner_user_id=user.id,
        environment="cloud",
        execution_device_id="cloud-device",
        priority="medium",
    )
    db.commit()
    return execution


def test_device_pull_claims_without_recording_unconfirmed_delivery(
    test_db: Session,
    test_user: User,
) -> None:
    from app.services.loop_item_executions.device_pull import _claim_execution

    execution = _make_execution(test_db, test_user)

    @contextmanager
    def _test_session():
        yield test_db

    with (
        patch(
            "app.services.loop_item_executions.device_pull.get_db_session",
            _test_session,
        ),
        patch(
            "app.services.loop_item_executions.device_pull."
            "loop_item_execution_service.build_executor_runtime_payload",
            return_value={
                "executionRequest": {
                    "prompt": "Build the calculator.",
                }
            },
        ),
    ):
        result = _claim_execution(
            owner_user_id=test_user.id,
            execution_target_id="cloud-device",
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            environment="cloud",
        )

    assert result["success"] is True
    assert result["task"]["execution_id"] == execution.id
    assert result["task"]["runtime_task_id"] == f"codex-queue-{execution.id}"
    test_db.refresh(execution)
    assert execution.status == "claimed"
    assert loop_datetime_value_is_unset(execution.start_requested_at)
    binding = (
        test_db.query(LoopItemTaskBinding)
        .filter(
            LoopItemTaskBinding.loop_item_id == execution.loop_item_id,
            LoopItemTaskBinding.task_id == f"codex-queue-{execution.id}",
        )
        .one()
    )
    assert binding.device_id == "cloud-device"


@pytest.mark.parametrize("claimed", [False, True])
def test_unconfirmed_lookup_locks_only_an_existing_claim(
    test_db: Session,
    test_user: User,
    claimed: bool,
) -> None:
    from app.services.loop_item_executions.device_pull import _unconfirmed_claim

    execution = _make_execution(test_db, test_user)
    if claimed:
        execution.status = "claimed"
        execution.runtime_device_id = "cloud-device"
        execution.runtime_instance_id = "runtime-1"
        test_db.commit()
    statements: list[str] = []

    def capture_statement(state) -> None:
        statements.append(str(state.statement.compile(dialect=mysql.dialect())))

    event.listen(test_db, "do_orm_execute", capture_statement)
    try:
        result = _unconfirmed_claim(
            test_db,
            owner_user_id=test_user.id,
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            environment="cloud",
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_statement)

    assert (result.id if result else None) == (execution.id if claimed else None)
    assert len(statements) == (2 if claimed else 1)
    assert "FOR UPDATE" not in statements[0]
    if claimed:
        assert "FOR UPDATE" in statements[1]
        assert "loop_item_executions.id =" in statements[1]
    test_db.refresh(execution)
    assert execution.status == ("claimed" if claimed else "queued")


def test_device_pull_records_delivery_only_after_runtime_acceptance(
    test_db: Session,
    test_user: User,
) -> None:
    from app.services.loop_item_executions.device_pull import (
        _claim_execution,
        acknowledge_execution,
    )

    execution = _make_execution(test_db, test_user)

    @contextmanager
    def _test_session():
        yield test_db

    with (
        patch(
            "app.services.loop_item_executions.device_pull.get_db_session",
            _test_session,
        ),
        patch(
            "app.services.loop_item_executions.device_pull."
            "loop_item_execution_service.build_executor_runtime_payload",
            return_value={
                "executionRequest": {
                    "prompt": "Build the calculator.",
                }
            },
        ),
    ):
        pulled = _claim_execution(
            owner_user_id=test_user.id,
            execution_target_id="cloud-device",
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            environment="cloud",
        )
        test_db.refresh(execution)
        assert loop_datetime_value_is_unset(execution.start_requested_at)

        acknowledged = acknowledge_execution(
            owner_user_id=test_user.id,
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            execution_id=execution.id,
            runtime_task_id=pulled["task"]["runtime_task_id"],
            accepted=True,
            prompt=pulled["task"]["prompt"],
            error=None,
        )

    assert acknowledged == {"success": True}
    test_db.refresh(execution)
    assert not loop_datetime_value_is_unset(execution.start_requested_at)
    assert execution.observed_state == "accepted"


def test_device_pull_marks_profile_preflight_failure_terminal(
    test_db: Session,
    test_user: User,
) -> None:
    from app.services.loop_item_executions.device_pull import _claim_execution

    execution = _make_execution(test_db, test_user)

    @contextmanager
    def _test_session():
        yield test_db

    with (
        patch(
            "app.services.loop_item_executions.device_pull.get_db_session",
            _test_session,
        ),
        patch(
            "app.services.loop_item_executions.device_pull."
            "loop_item_execution_service.build_executor_runtime_payload",
            side_effect=WeworkExecutionProfileError("invalid runtime profile"),
        ),
    ):
        result = _claim_execution(
            owner_user_id=test_user.id,
            execution_target_id="cloud-device",
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            environment="cloud",
        )

    assert result == {
        "success": False,
        "error": "invalid runtime profile",
        "task": None,
    }
    test_db.refresh(execution)
    assert execution.status == "failed"
    assert execution.error_message == "invalid runtime profile"


def test_device_pull_redelivers_same_unconfirmed_claim_before_new_work(
    test_db: Session,
    test_user: User,
) -> None:
    from app.services.loop_item_executions.device_pull import _claim_execution

    first = _make_execution(test_db, test_user)
    first_item = test_db.get(LoopItem, first.loop_item_id)
    first_agent = test_db.get(ProjectChatAgent, first.agent_id)
    assert first_item is not None
    assert first_agent is not None
    second_item = LoopItem(
        id=f"T{uuid.uuid4().hex[:10]}",
        cloud_project_id=first_item.cloud_project_id,
        title="Run me second",
        description="Build the calculator again.",
        status="inbox",
        created_by_user_id=test_user.id,
        metadata_json={},
    )
    test_db.add(second_item)
    test_db.commit()
    second = loop_item_execution_service.create_for_assignment(
        test_db,
        loop_item_id=second_item.id,
        cloud_project_id=second_item.cloud_project_id,
        agent=first_agent,
        assigner_user_id=test_user.id,
        environment="cloud",
        execution_device_id="cloud-device",
        priority="medium",
    )
    test_db.commit()

    @contextmanager
    def _test_session():
        yield test_db

    with (
        patch(
            "app.services.loop_item_executions.device_pull.get_db_session",
            _test_session,
        ),
        patch(
            "app.services.loop_item_executions.device_pull."
            "loop_item_execution_service.build_executor_runtime_payload",
            side_effect=lambda _db, execution, **_kwargs: {
                "executionRequest": {"prompt": execution.loop_item_id}
            },
        ),
    ):
        first_pull = _claim_execution(
            owner_user_id=test_user.id,
            execution_target_id="cloud-device",
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            environment="cloud",
        )
        repeated_pull = _claim_execution(
            owner_user_id=test_user.id,
            execution_target_id="cloud-device",
            runtime_device_id="cloud-device",
            runtime_instance_id="runtime-1",
            environment="cloud",
        )

    assert first_pull["task"]["execution_id"] == first.id
    assert repeated_pull["task"]["execution_id"] == first.id
    assert (
        repeated_pull["task"]["runtime_task_id"]
        == first_pull["task"]["runtime_task_id"]
    )
    test_db.refresh(first)
    test_db.refresh(second)
    assert first.status == "claimed"
    assert loop_datetime_value_is_unset(first.start_requested_at)
    assert second.status == "queued"


def test_periodic_scan_does_not_dispatch_runtime_work(
    test_db: Session,
    monkeypatch,
) -> None:
    from collections.abc import Iterable

    from fastapi import HTTPException

    from app.core.config import settings
    from app.models.loop_item_execution import LoopItemExecution
    from app.services.collaboration_permissions import PermissionDecision
    from app.services.runtime_cancellation import RuntimeCancellationTarget
    from app.tasks.robot_queue_tasks import scan_robot_queue

    def execution(task_id: str, state: str) -> LoopItemExecution:
        return LoopItemExecution(
            status=state,
            runtime_task_id=task_id,
            execution_device_id="device",
            executor_owner_user_id=1,
        )

    stopping = execution("stopping", "cancel_requested")
    unavailable = execution("unavailable", "running")
    revoked = execution("revoked", "running")
    incoming = execution("next-pass", "running")
    # A slow stop in the first page must not block the third authority check.
    monkeypatch.setattr("app.services.collaboration_revocation.SWEEP_BATCH_SIZE", 1)
    burst = execution("burst", "running")
    test_db.add_all([stopping, revoked, burst, unavailable])
    test_db.commit()
    delivered: list[str] = []
    fresh_stop = Event()
    last_checked = Event()

    def check(_db: Session, row: LoopItemExecution) -> PermissionDecision:
        if row.runtime_task_id == "revoked":
            _db.add(incoming)
        if row.runtime_task_id == "unavailable":
            assert fresh_stop.wait(
                timeout=3
            ), "Committed revocations must reach the device during the scan"
            last_checked.set()
            raise HTTPException(502, "Provider unavailable")
        return PermissionDecision(False, None, reason="resource_removed")

    def publish(targets: Iterable[RuntimeCancellationTarget]) -> None:
        for target in targets:
            if target.task_id == "stopping":
                assert fresh_stop.wait(
                    timeout=3
                ), "An old stop blocked a new revocation"
            elif target.task_id == "revoked":
                fresh_stop.set()
                assert last_checked.wait(
                    timeout=3
                ), "Slow stop blocked authority checks"
            delivered.append(target.task_id)

    @contextmanager
    def _acquired(*args, **kwargs):
        yield True

    @contextmanager
    def _test_session():
        yield test_db

    monkeypatch.setattr(settings, "ROBOT_QUEUE_SCHEDULER_ENABLED", True)
    with (
        patch("app.db.session.get_db_session", _test_session),
        patch("app.services.collaboration_revocation.execution_permission", check),
        patch("app.tasks.robot_queue_tasks.emit_runtime_cancellations", publish),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service.recovery_scan",
            return_value=(2, 1),
        ),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service.stall_scan",
            return_value=[],
        ),
        patch(
            "app.tasks.robot_queue_tasks.distributed_lock.acquire_watchdog_context",
            _acquired,
        ),
    ):
        result = scan_robot_queue.run()

    assert sorted(delivered) == ["burst", "revoked", "stopping"]
    assert burst.status == "cancel_requested"
    assert stopping.status == "cancel_requested" and not stopping.execution_note
    assert unavailable.status == "running"
    assert incoming.id is not None and incoming.status == "running"
    assert revoked.status == "cancel_requested"
    assert revoked.execution_note.startswith("Collaboration authorization revoked: ")
    assert result == {
        "status": "ok",
        "requeued": 2,
        "unknown": 1,
        "reconciled": 0,
        "stalled": 0,
    }


def test_periodic_scan_publishes_with_write_only_redis_manager(
    test_db: Session,
    test_user: User,
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.tasks.robot_queue_tasks import scan_robot_queue

    _make_execution(test_db, test_user)

    @contextmanager
    def _acquired(*args, **kwargs):
        yield True

    @contextmanager
    def _test_session():
        yield test_db

    manager = MagicMock()
    monkeypatch.setattr(settings, "ROBOT_QUEUE_SCHEDULER_ENABLED", True)
    with (
        patch("app.db.session.get_db_session", _test_session),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service.recovery_scan",
            return_value=(0, 0),
        ),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service.stall_scan",
            return_value=[],
        ),
        patch(
            "app.tasks.robot_queue_tasks.distributed_lock.acquire_watchdog_context",
            _acquired,
        ),
        patch(
            "app.tasks.robot_queue_tasks.socketio.RedisManager",
            return_value=manager,
        ) as redis_manager,
    ):
        result = scan_robot_queue.run()

    assert result["status"] == "ok"
    redis_manager.assert_called_once_with(settings.REDIS_URL, write_only=True)
    manager.emit.assert_called_once_with(
        "runtime.tasks.available",
        {},
        room=f"execution-target:{test_user.id}:cloud-device",
        namespace="/local-executor",
    )


def test_periodic_scan_publishes_unbound_work_to_project_environment(
    test_db: Session,
    test_user: User,
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.tasks.robot_queue_tasks import scan_robot_queue

    execution = _make_execution(test_db, test_user)
    device = (
        test_db.query(Kind)
        .filter(
            Kind.kind == "Device",
            Kind.name == "cloud-device",
            Kind.user_id == test_user.id,
        )
        .one()
    )
    execution.execution_device_id = ""
    test_db.commit()

    @contextmanager
    def _acquired(*args, **kwargs):
        yield True

    @contextmanager
    def _test_session():
        yield test_db

    manager = MagicMock()
    monkeypatch.setattr(settings, "ROBOT_QUEUE_SCHEDULER_ENABLED", True)
    with (
        patch("app.db.session.get_db_session", _test_session),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service.recovery_scan",
            return_value=(0, 0),
        ),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service.stall_scan",
            return_value=[],
        ),
        patch(
            "app.tasks.robot_queue_tasks.distributed_lock.acquire_watchdog_context",
            _acquired,
        ),
        patch(
            "app.tasks.robot_queue_tasks.socketio.RedisManager",
            return_value=manager,
        ),
    ):
        result = scan_robot_queue.run()

    assert result["status"] == "ok"
    manager.emit.assert_called_once_with(
        "runtime.tasks.available",
        {},
        room=f"execution-target:{test_user.id}:cloud-device",
        namespace="/local-executor",
    )


def test_routed_queue_wakes_shared_runner_owner_and_rechecks_revocation(
    test_client,
    test_db: Session,
    test_user: User,
    test_admin_user: User,
    test_token: str,
) -> None:
    from app.schemas.runner_routing import RunnerCatalog
    from app.services.runner_routing import save_catalog
    from app.tasks.robot_queue_tasks import _queued_devices

    workspace = test_client.post(
        "/api/v1/workspaces",
        headers={"Authorization": f"Bearer {test_token}"},
        json={"name": "Shared queue regression"},
    ).json()
    execution = _make_execution(test_db, test_user)
    runner = (
        test_db.query(Kind)
        .filter_by(kind="Device", name="cloud-device", user_id=test_user.id)
        .one()
    )
    runner.user_id = test_admin_user.id
    model = {"runtime": "codex", "provider": "openai", "model_id": "shared-model"}
    save_catalog(
        test_db,
        runner,
        RunnerCatalog(
            models=[
                {
                    **model,
                    "label": "Shared model",
                    "local_model_id": "native-model",
                }
            ]
        ),
    )
    project = test_db.get(CloudProject, execution.cloud_project_id)
    old_grant = (
        test_db.query(ResourceMember)
        .filter_by(
            resource_type="Device",
            resource_id=runner.id,
            entity_type="workspace",
            entity_id=str(project.workspace_id),
        )
        .one()
    )
    test_db.delete(old_grant)
    agent_grant = (
        test_db.query(ResourceMember)
        .filter_by(
            resource_type="Workspace",
            resource_id=project.workspace_id,
            entity_type="project_agent",
            entity_id=execution.agent_id,
        )
        .one()
    )
    agent_grant.resource_id = int(workspace["id"])
    parent = (
        test_db.query(ResourceMember)
        .filter_by(
            resource_type="CloudProject",
            resource_id=int(project.id),
            entity_type="workspace",
        )
        .one()
    )
    parent.entity_id = str(workspace["id"])
    test_db.flush()
    test_db.refresh(project)
    authorize_resource(test_db, project, runner)
    grant = (
        test_db.query(ResourceMember)
        .filter_by(
            resource_type="Device",
            resource_id=runner.id,
            entity_type="workspace",
            entity_id=str(project.workspace_id),
        )
        .one()
    )
    execution.execution_device_id = ""
    execution.execution_payload = json.dumps(
        {
            "runtime_selection": {
                "runner_routing": {
                    "execution_policy": {
                        "mode": "fixed",
                        "environment_id": str(runner.id),
                    },
                    "model": model,
                }
            },
        }
    )
    test_db.commit()

    assert _queued_devices(test_db) == [(test_admin_user.id, "cloud-device")]

    test_db.delete(grant)
    test_db.commit()
    assert _queued_devices(test_db) == []


def test_runtime_cancel_routes_through_execution_target() -> None:
    """The control ACK accepts cancellation without manufacturing a terminal fact."""

    from app.models.loop_item_execution import LoopItemExecution
    from app.tasks.robot_queue_tasks import emit_runtime_cancels

    execution = LoopItemExecution(
        id=13,
        executor_owner_user_id=9,
        execution_device_id="app-record-65",
        runtime_device_id="electron-runtime-device",
        runtime_task_id="codex-queue-13",
    )
    response = MagicMock(status_code=200)
    response.json.return_value = {"emitted": True, "accepted": True}
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = response

    with (
        patch("httpx.Client", return_value=client),
        patch(
            "app.tasks.robot_queue_tasks.loop_item_execution_service."
            "confirm_runtime_cancelled"
        ) as confirm_runtime_cancelled,
    ):
        cancelled = emit_runtime_cancels([execution])

    assert cancelled == {13}
    client.post.assert_called_once()
    assert client.post.call_args.kwargs["json"] == {
        "user_id": 9,
        "device_id": "app-record-65",
        "method": "runtime.tasks.cancel",
        "payload": {
            "taskId": "codex-queue-13",
            "deviceId": "electron-runtime-device",
        },
        "wait_ack": True,
        "ack_timeout_seconds": 15,
    }
    confirm_runtime_cancelled.assert_not_called()


async def test_queue_wakeup_only_emits_availability(
    test_db: Session,
    test_user: User,
) -> None:
    from app.tasks.robot_queue_tasks import consume_queues_background

    _make_execution(test_db, test_user)
    event_loop_thread = get_ident()

    @contextmanager
    def _test_session():
        assert get_ident() != event_loop_thread
        yield test_db

    sio = AsyncMock()
    with (
        patch("app.db.session.get_db_session", _test_session),
        patch("app.core.socketio.get_sio", return_value=sio),
    ):
        await consume_queues_background()

    sio.emit.assert_awaited_once_with(
        "runtime.tasks.available",
        {},
        room=f"execution-target:{test_user.id}:cloud-device",
        namespace="/local-executor",
    )


async def test_operation_wakeup_does_not_scan_or_prepare_other_executions(
    test_db, test_user
):
    from app.tasks.robot_queue_tasks import notify_execution_targets, wake_executions

    execution = _make_execution(test_db, test_user)
    with (
        patch("app.tasks.robot_queue_tasks._prepare_queue_targets") as scan,
        patch.object(
            loop_item_execution_service, "prepare_queued_assignments"
        ) as prepare,
        patch("app.core.async_utils.schedule_async_task") as schedule,
        patch("app.core.socketio.get_sio", return_value=AsyncMock()) as socket,
    ):
        wake_executions(test_db, [execution])
        callback, targets = schedule.call_args.args
        await callback(targets)

    scan.assert_not_called()
    prepare.assert_not_called()
    schedule.assert_called_once_with(
        notify_execution_targets, [(test_user.id, "cloud-device")]
    )
    socket.return_value.emit.assert_awaited_once_with(
        "runtime.tasks.available",
        {},
        room=f"execution-target:{test_user.id}:cloud-device",
        namespace="/local-executor",
    )


def test_operation_wakeup_preserves_shared_runner_ownership_and_revocation(
    test_db, test_user, test_admin_user
):
    from app.tasks.robot_queue_tasks import notify_execution_targets, wake_executions

    execution = _make_execution(test_db, test_user)
    _make_execution(test_db, test_admin_user)
    shared = (
        test_db.query(Kind)
        .filter_by(kind="Device", namespace="default", user_id=test_admin_user.id)
        .one()
    )
    project = test_db.get(CloudProject, execution.cloud_project_id)
    authorize_resource(test_db, project, shared)
    execution.execution_device_id = ""
    test_db.commit()
    with patch("app.core.async_utils.schedule_async_task") as schedule:
        wake_executions(test_db, [execution])
    schedule.assert_called_once_with(
        notify_execution_targets,
        sorted([(test_user.id, "cloud-device"), (test_admin_user.id, "cloud-device")]),
    )
    test_db.query(ResourceMember).filter_by(
        resource_type="Device",
        resource_id=shared.id,
        entity_type="project",
        entity_id=str(project.id),
    ).delete()
    test_db.commit()
    with patch("app.core.async_utils.schedule_async_task") as schedule:
        wake_executions(test_db, [execution])
    schedule.assert_called_once_with(
        notify_execution_targets, [(test_user.id, "cloud-device")]
    )


async def test_heartbeat_reconciliation_queries_only_unconfirmed_executions(
    test_db: Session,
) -> None:
    from app.tasks.robot_queue_tasks import reconcile_device_executions

    @contextmanager
    def _test_session():
        yield test_db

    with (
        patch("app.db.session.get_db_session", _test_session),
        patch.object(
            loop_item_execution_service,
            "active_for_device_reconciliation",
            return_value=[],
        ) as active_for_device,
        patch("app.core.socketio.get_sio") as get_sio,
    ):
        reconciled = await reconcile_device_executions(
            user_id=7,
            device_id="cloud-device",
            needs_confirmation_only=True,
        )

    assert reconciled == 0
    active_for_device.assert_called_once_with(
        test_db,
        owner_user_id=7,
        runtime_device_id="cloud-device",
        needs_confirmation_only=True,
    )
    get_sio.assert_not_called()


@pytest.mark.parametrize("needs_confirmation_only", [False, True])
async def test_device_inventory_does_not_reconcile_group_dispatch_aggregates(
    test_db: Session, test_user: User, needs_confirmation_only: bool
) -> None:
    execution = _make_execution(test_db, test_user)
    execution.status = "claimed"
    execution.observed_state = "accepted"
    execution.runtime_device_id = "cloud-device"
    execution.runtime_task_id = f"codex-queue-{execution.id}"
    test_db.commit()
    options = {
        "owner_user_id": test_user.id,
        "runtime_device_id": "cloud-device",
        "needs_confirmation_only": needs_confirmation_only,
    }
    assert loop_item_execution_service.active_for_device_reconciliation(
        test_db, **options
    ) == [execution]

    payload = execution.execution_intent
    payload["runtime_selection"]["executor_kind"] = "collaboration_group_dispatch"
    execution.execution_payload = json.dumps(payload)
    test_db.commit()

    @contextmanager
    def _test_session():
        yield test_db

    from app.tasks.robot_queue_tasks import reconcile_device_executions

    with (
        patch("app.db.session.get_db_session", _test_session),
        patch("app.core.socketio.get_sio") as get_sio,
    ):
        assert (
            await reconcile_device_executions(
                user_id=test_user.id,
                device_id="cloud-device",
                needs_confirmation_only=needs_confirmation_only,
            )
            == 0
        )
    get_sio.assert_not_called()
    test_db.refresh(execution)
    assert execution.status == "claimed"
    assert execution.observed_state == "accepted"
