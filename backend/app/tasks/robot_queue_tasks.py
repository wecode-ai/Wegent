# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Maintenance and notifications for the durable robot execution queue.

Executors pull cloud work through their current Socket.IO connection. Celery
only repairs durable leases, detects stalls, and publishes queue metrics.
"""

import logging
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor

import socketio
from prometheus_client import Counter, Gauge
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.distributed_lock import distributed_lock
from app.models.kind import Kind
from app.models.loop_item_execution import LoopItemExecution
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.services.device.runtime_route import runtime_device_route_id
from app.services.device_service import device_service
from app.services.execution_permission_scope import execution_resource_scope
from app.services.loop_item_executions.cancellation import (
    PendingCancellation,
    execution_cancellation_target,
)
from app.services.loop_item_executions.service import loop_item_execution_service
from app.services.runtime_cancellation import emit_runtime_cancellations
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)

ROBOT_QUEUE_SCAN_LOCK_TIMEOUT = 120

ROBOT_QUEUE_RECOVERED_TOTAL = Counter(
    "robot_queue_recovered_total",
    "Robot queue runs recovered by lease expiry",
    ["action"],
)
ROBOT_QUEUE_DEPTH = Gauge(
    "robot_queue_depth",
    "Number of queued robot runs",
)
ROBOT_QUEUE_RUNNING = Gauge(
    "robot_queue_running",
    "Number of running robot runs",
)


@celery_app.task(bind=True, name="app.tasks.robot_queue_tasks.scan_robot_queue")
def scan_robot_queue(self) -> dict:
    """Repair durable state and metrics without dispatching Runtime work."""

    if not settings.ROBOT_QUEUE_SCHEDULER_ENABLED:
        return {"status": "skipped", "reason": "scheduler_disabled"}
    from app.db.session import get_db_session

    with distributed_lock.acquire_watchdog_context(
        "scan_robot_queue",
        expire_seconds=ROBOT_QUEUE_SCAN_LOCK_TIMEOUT,
    ) as acquired:
        if not acquired:
            return {"status": "skipped", "reason": "lock_held_by_another_instance"}
        with get_db_session() as db:
            _revalidate_and_cancel(db)
            requeued, unknown = loop_item_execution_service.recovery_scan(db)
            ROBOT_QUEUE_RECOVERED_TOTAL.labels(action="requeued").inc(requeued)
            ROBOT_QUEUE_RECOVERED_TOTAL.labels(action="unknown").inc(unknown)
            stalled = loop_item_execution_service.stall_scan(db)
            if stalled:
                logger.warning(
                    "[RobotQueue] Stall scan stopped %s run(s): %s",
                    len(stalled),
                    [run.id for run in stalled],
                )
                emit_runtime_cancels(stalled)
            ROBOT_QUEUE_DEPTH.set(
                db.scalar(
                    select(func.count(LoopItemExecution.id)).where(
                        LoopItemExecution.status == "queued"
                    )
                )
                or 0
            )
            ROBOT_QUEUE_RUNNING.set(
                db.scalar(
                    select(func.count(LoopItemExecution.id)).where(
                        LoopItemExecution.status == "running"
                    )
                )
                or 0
            )
            _publish_work_availability(_queued_devices(db))
            return {
                "status": "ok",
                "requeued": requeued,
                "unknown": unknown,
                "reconciled": 0,
                "stalled": len(stalled),
            }


def _revalidate_and_cancel(db: Session) -> None:
    """Keep slow stop acknowledgements off the authority-checking path."""
    from app.services.collaboration_revocation import (
        iter_revoked_work,
        pending_runtime_cancellations,
    )

    pending = pending_runtime_cancellations(db)
    seen = {target.identity for target in pending}
    # Only immutable routes leave the session thread. At most one replay and
    # one newly committed page can be in flight, even on slow devices.
    with ThreadPoolExecutor(max_workers=2) as worker:
        replay = worker.submit(emit_runtime_cancellations, pending) if pending else None
        delivery = None
        overflow = False
        for batch in iter_revoked_work(db):
            fresh = [target for target in batch if target.identity not in seen]
            if not fresh:
                continue
            if delivery is not None:
                if not delivery.done():
                    # The committed cancellation is already a durable stop request.
                    overflow = True
                    continue
                delivery.result()
            seen.update(target.identity for target in fresh)
            delivery = worker.submit(emit_runtime_cancellations, fresh)
        if delivery is not None:
            delivery.result()
        if overflow:
            emit_runtime_cancellations(
                target
                for target in pending_runtime_cancellations(db)
                if target.identity not in seen
            )
        if replay is not None:
            replay.result()


@execution_resource_scope()
def _queued_devices(db) -> list[tuple[int, str]]:
    loop_item_execution_service.prepare_queued_assignments(db)
    bound_rows = db.execute(
        select(
            LoopItemExecution.executor_owner_user_id,
            LoopItemExecution.execution_device_id,
        )
        .where(
            LoopItemExecution.status == "queued",
            LoopItemExecution.execution_environment.in_(("local", "cloud")),
            LoopItemExecution.execution_device_id.is_not(None),
            LoopItemExecution.execution_device_id != "",
        )
        .distinct()
    ).all()
    devices = {(int(row[0]), str(row[1])) for row in bound_rows if row[0] and row[1]}
    devices.update(_unbound_queue_devices(db))
    devices.update(_routed_queue_devices(db))
    from app.services.workspace_cleanup_intents import due_execution_targets

    devices.update(due_execution_targets(db))
    return sorted(devices)


def _unbound_queue_devices(db) -> set[tuple[int, str]]:
    """Resolve project-authorized devices without cross-collation joins."""

    queued_projects = db.execute(
        select(
            LoopItemExecution.executor_owner_user_id,
            LoopItemExecution.cloud_project_id,
        )
        .where(
            LoopItemExecution.status == "queued",
            LoopItemExecution.execution_environment.in_(("local", "cloud")),
            LoopItemExecution.execution_device_id == "",
            ~LoopItemExecution.uses_runner_routing,
            ~LoopItemExecution.assignment_pending,
        )
        .distinct()
    ).all()
    if not queued_projects:
        return set()
    project_ids = {str(project_id) for _, project_id in queued_projects if project_id}
    grants = (
        db.query(ResourceMember.entity_id, ResourceMember.resource_id)
        .filter(
            ResourceMember.resource_type == ResourceType.DEVICE.value,
            ResourceMember.entity_type == "project",
            ResourceMember.entity_id.in_(project_ids),
            ResourceMember.status == MemberStatus.APPROVED.value,
        )
        .all()
    )
    granted_device_ids_by_project: dict[str, set[int]] = {}
    for project_id, device_id in grants:
        if project_id and device_id:
            granted_device_ids_by_project.setdefault(str(project_id), set()).add(
                int(device_id)
            )
    device_ids = {
        device_id
        for granted_ids in granted_device_ids_by_project.values()
        for device_id in granted_ids
    }
    if not device_ids:
        return set()
    active_devices = (
        db.query(Kind)
        .filter(
            Kind.id.in_(device_ids),
            Kind.kind == "Device",
            Kind.is_active.is_(True),
        )
        .all()
    )
    devices_by_id = {int(device.id): device for device in active_devices}
    return {
        (int(owner_user_id), runtime_device_route_id(device))
        for owner_user_id, project_id in queued_projects
        for device_id in granted_device_ids_by_project.get(str(project_id), set())
        if owner_user_id
        and (device := devices_by_id.get(device_id)) is not None
        and int(device.user_id) == int(owner_user_id)
        and runtime_device_route_id(device)
    }


def _offered_runner_ids(execution: LoopItemExecution) -> set[int] | None:
    """Narrow the wake-up probe. Only eligible_runner can authorize a target."""
    route = execution.runtime_selection.get("runner_routing") or {}
    if "project_device_offer" not in route:
        return None
    candidate = (route.get("execution_policy") or {}).get("environment_id")
    if (
        isinstance(candidate, str)
        and candidate.isascii()
        and candidate.isdecimal()
        and len(candidate) <= 19
        and 0 < int(candidate) < 2**63
    ):
        return {int(candidate)}
    return set()


def _routed_queue_devices(db: Session) -> set[tuple[int, str]]:
    """Wake eligible runners using their owner, not the Issue assigner's identity."""

    from app.services.runner_routing import eligible_runner, visible_environment_ids

    executions = (
        db.query(LoopItemExecution)
        .filter(
            LoopItemExecution.status == "queued",
            LoopItemExecution.execution_device_id == "",
            LoopItemExecution.uses_runner_routing,
        )
        .all()
    )
    candidate_ids = {
        execution.id: (
            offered
            if (offered := _offered_runner_ids(execution)) is not None
            else visible_environment_ids(
                db, execution.assigner_user_id, execution.cloud_project_id
            )
        )
        for execution in executions
    }
    device_ids = {device_id for ids in candidate_ids.values() for device_id in ids}
    devices = {
        device.id: device
        for device in db.query(Kind).filter(
            Kind.id.in_(device_ids),
            Kind.kind == "Device",
            Kind.is_active.is_(True),
        )
    }
    return {
        (int(device.user_id), runtime_device_route_id(device))
        for execution in executions
        for device_id in candidate_ids[execution.id]
        if (device := devices.get(device_id)) is not None
        and runtime_device_route_id(device)
        and eligible_runner(db, execution, device)
    }


def _publish_work_availability(devices: list[tuple[int, str]]) -> None:
    """Publish from Celery without borrowing the uvicorn event loop."""

    if not devices:
        return
    logger.info(
        "[RobotQueue] Publishing work availability source=celery targets=%s",
        devices,
    )
    manager = socketio.RedisManager(settings.REDIS_URL, write_only=True)
    for owner_user_id, device_id in devices:
        manager.emit(
            "runtime.tasks.available",
            {},
            room=f"execution-target:{owner_user_id}:{device_id}",
            namespace="/local-executor",
        )


def _prepare_queue_targets() -> list[tuple[int, str]]:
    from app.db.session import get_db_session

    with get_db_session() as db:
        return _queued_devices(db)


@trace_async("robot_queue.consume", tracer_name="backend")
async def consume_queues_background() -> None:
    """Notify connected Executors; the notification never carries work."""

    try:
        devices = await run_in_threadpool(_prepare_queue_targets)
        await notify_execution_targets(devices)
    except Exception:
        logger.exception("[RobotQueue] Work availability notification failed")


@trace_async("robot_queue.notify_targets", tracer_name="backend")
async def notify_execution_targets(devices: list[tuple[int, str]]) -> None:
    """Signal already selected targets without reading or preparing the queue."""
    from app.core.socketio import get_sio

    try:
        if devices:
            logger.info(
                "[RobotQueue] Publishing work availability source=api targets=%s",
                devices,
            )
        for owner_user_id, device_id in devices:
            await get_sio().emit(
                "runtime.tasks.available",
                {},
                room=f"execution-target:{owner_user_id}:{device_id}",
                namespace="/local-executor",
            )
    except Exception:
        logger.exception("[RobotQueue] Work availability notification failed")


def wake_executions(db: Session, executions: list[LoopItemExecution]) -> None:
    """Wake only committed executions from this operation, without a queue scan."""
    from app.core.async_utils import schedule_async_task
    from app.services.runner_routing import eligible_runner, execution_environment_ids

    targets: set[tuple[int, str]] = set()
    for execution in executions:
        if execution.status != "queued" or execution.execution_environment not in {
            "local",
            "cloud",
        }:
            continue
        if execution.execution_device_id:
            targets.add(
                (execution.executor_owner_user_id, execution.execution_device_id)
            )
            continue
        offered = _offered_runner_ids(execution)
        device_ids = (
            offered
            if offered is not None
            else execution_environment_ids(
                db, execution.cloud_project_id, execution.agent_id
            )
        )
        for device in db.query(Kind).filter(
            Kind.id.in_(device_ids),
            Kind.kind == "Device",
            True if offered is not None else Kind.namespace == "default",
            Kind.is_active.is_(True),
        ):
            if offered is not None and not eligible_runner(db, execution, device):
                continue
            route_id = runtime_device_route_id(device)
            if route_id:
                targets.add((int(device.user_id), route_id))
    if targets:
        schedule_async_task(notify_execution_targets, sorted(targets))


def emit_runtime_cancels(
    executions: Iterable[LoopItemExecution | PendingCancellation],
) -> set[int]:
    """Request Runtime cancellation and return executions whose RPC was accepted.

    The RPC ACK proves only that Runtime accepted the control request. The
    execution remains ``cancel_requested`` until a terminal Runtime event or a
    trusted transcript snapshot proves that the task actually stopped.
    """

    execution_ids_by_target: dict[tuple[int, str, str], set[int]] = {}
    targets = []
    for execution in executions:
        target = execution_cancellation_target(execution)
        if target is not None:
            targets.append(target)
            execution_ids_by_target.setdefault(target.identity, set()).add(execution.id)
    return {
        execution_id
        for target in emit_runtime_cancellations(targets)
        for execution_id in execution_ids_by_target[target.identity]
    }


async def reconcile_device_executions(
    *,
    user_id: int,
    device_id: str,
    needs_confirmation_only: bool = False,
) -> int:
    """Reconcile active runs through the Executor's current local socket."""

    from app.core.socketio import get_sio
    from app.db.session import get_db_session

    with get_db_session() as db:
        executions = loop_item_execution_service.active_for_device_reconciliation(
            db,
            owner_user_id=user_id,
            runtime_device_id=device_id,
            needs_confirmation_only=needs_confirmation_only,
        )
        execution_refs = [
            (execution.id, execution.runtime_task_id)
            for execution in executions
            # Dispatch envelopes are aggregates, not Runtime conversations.
            # Manager decisions own completion across successive member rounds.
            if execution.executor_type != "collaboration_group_dispatch"
        ]
    if not execution_refs:
        return 0

    online = await device_service.get_device_online_info(user_id, device_id)
    socket_id = (online or {}).get("socket_id") if online else None
    if not socket_id:
        return 0
    try:
        response = await get_sio().call(
            "runtime:rpc",
            {"method": "runtime.tasks.list", "payload": {}},
            to=socket_id,
            namespace="/local-executor",
            timeout=15,
        )
    except Exception:
        logger.exception(
            "[RobotQueue] Device reconciliation failed user=%s device=%s",
            user_id,
            device_id,
        )
        return 0
    if not isinstance(response, dict) or not response.get("success"):
        return 0

    snapshots: dict[str, dict] = {}
    for workspace in response.get("workspaces", []):
        if not isinstance(workspace, dict):
            continue
        for task in workspace.get("tasks", []):
            if not isinstance(task, dict):
                continue
            task_id = str(task.get("taskId") or task.get("task_id") or "")
            if task_id:
                snapshots[task_id] = task

    reconciled = 0
    with get_db_session() as db:
        for execution_id, runtime_task_id in execution_refs:
            snapshot = snapshots.get(runtime_task_id)
            loop_item_execution_service.reconcile_runtime_snapshot(
                db,
                execution_id=execution_id,
                runtime_status=(
                    str(snapshot.get("status") or "") if snapshot else "missing"
                ),
                running=bool(snapshot.get("running")) if snapshot else False,
                turn_status=(
                    str(snapshot.get("turnStatus") or snapshot.get("turn_status") or "")
                    if snapshot
                    else None
                ),
            )
            reconciled += 1
    return reconciled
