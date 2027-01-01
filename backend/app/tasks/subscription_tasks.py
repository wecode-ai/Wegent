# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Scan, dispatch and recover Code Wiki scheduled updates."""

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterator, List, Literal, Optional, Tuple

from prometheus_client import Counter
from sqlalchemy.engine import Row
from sqlalchemy.orm import Query, Session

from app.core.celery_app import celery_app
from app.core.config import settings
from app.services.subscription.helpers import validate_subscription_for_read
from shared.telemetry.decorators import capture_trace_context, trace_background

logger = logging.getLogger(__name__)

SUBSCRIPTION_QUEUE_SIZE = Counter(
    "subscription_tasks_queued_total",
    "Total subscription tasks queued for execution",
)

SUBSCRIPTION_BATCH_SIZE = 100


@trace_background("code_wiki_scheduled_update", "knowledge.scheduler")
def _run_code_wiki_scheduled_update(
    subscription_id: int,
    execution_id: int,
    trace_context: Optional[Dict[str, str]] = None,
) -> None:
    """Launch one Code Wiki update using a session owned by this worker."""
    from app.db.session import SessionLocal
    from app.services.knowledge.code_wiki.scheduled_update import (
        execute_scheduled_update,
    )

    db = SessionLocal()
    try:
        execute_scheduled_update(
            db, subscription_id=subscription_id, execution_id=execution_id
        )
    finally:
        db.close()


@celery_app.task(name="app.tasks.subscription_tasks.execute_code_wiki_scheduled_update")
def execute_code_wiki_scheduled_update(subscription_id: int, execution_id: int) -> None:
    _run_code_wiki_scheduled_update(subscription_id, execution_id)


def _send_wiki_execution(
    subscription_id: int, execution_id: int, use_sync: bool
) -> None:
    if use_sync:
        import threading

        threading.Thread(
            target=_run_code_wiki_scheduled_update,
            args=(subscription_id, execution_id),
            kwargs={"trace_context": capture_trace_context()},
            daemon=True,
        ).start()
        return

    execute_code_wiki_scheduled_update.delay(subscription_id, execution_id)


def _claim_and_dispatch_wiki(db: Session, subscription: Row, *, use_sync: bool) -> bool:
    from app.ipc import subscriptions
    from app.schemas.subscription import BackgroundExecutionStatus
    from app.services.knowledge.code_wiki.scheduled_update import next_wiki_slot

    plan_id = subscription.id
    internal = subscription.internal
    execution_id = subscriptions.claim(
        db, plan_id, internal["next_execution_time"], next_wiki_slot(internal)
    )
    if execution_id is None:
        return False
    try:
        _send_wiki_execution(plan_id, execution_id, use_sync)
    except Exception as exc:
        subscriptions.finish(
            db,
            execution_id=execution_id,
            status=BackgroundExecutionStatus.FAILED,
            error_message=f"Dispatch failed: {exc}",
        )
        raise
    return True


def _wiki_subscription():
    """Only Code Wiki schedules remain on the Python scheduler."""
    from app.models.kind import Kind

    return Kind.json[("spec", "codeWikiRef", "id")].as_integer() > 0


def _wiki_execution(execution):
    from sqlalchemy import select

    from app.models.kind import Kind

    return execution.subscription_id.in_(
        select(Kind.id).where(Kind.kind == "Subscription", _wiki_subscription())
    )


def _active_wiki_query(db: Session, *, discovery: bool = False) -> Query:
    from sqlalchemy import func, literal_column

    from app.models.kind import Kind

    # Scalar projections survive the commits made by IPC claims without ORM reloads.
    query = db.query(
        Kind.id,
        Kind.name,
        Kind.json["_internal"].label("internal"),
        Kind.json[("spec", "trigger")].label("trigger"),
    ).filter(Kind.kind == "Subscription", Kind.is_active == True, _wiki_subscription())
    if discovery and db.get_bind().dialect.name == "mysql":
        # Match the indexed virtual column even when connection charsets differ.
        # The path alone is only a candidate filter; keep the signed ID check.
        has_ref_id = func.json_contains_path(
            Kind.json,
            literal_column("_utf8mb4'one'"),
            literal_column("_utf8mb4'$.spec.codeWikiRef.id'"),
        )
        query = query.filter(has_ref_id == 1)
    return query


def _expired(internal: dict, now_utc: datetime) -> bool:
    from app.services.subscription.helpers import is_subscription_expired

    try:
        value = internal.get("expires_at")
        return bool(value) and is_subscription_expired(
            datetime.fromisoformat(value), now_utc
        )
    except (ValueError, TypeError):
        return False


def _action(row: Row, now_utc: datetime) -> Literal["skip", "expire", "invalid", "due"]:
    from app.schemas.subscription import SubscriptionTriggerType

    internal = row.internal or {}
    if not internal.get("enabled", True):
        return "skip"
    if _expired(internal, now_utc):
        return "expire"
    if internal.get("trigger_type") not in (
        SubscriptionTriggerType.CRON.value,
        SubscriptionTriggerType.INTERVAL.value,
        SubscriptionTriggerType.ONE_TIME.value,
    ):
        return "skip"
    if not _is_trigger_config_valid(row.trigger or {}):
        return "invalid"
    try:
        if datetime.fromisoformat(internal.get("next_execution_time")) <= now_utc:
            return "due"
    except (ValueError, TypeError):
        pass
    return "skip"


def _iter_active_wiki_batches(
    db: Session, now_utc: datetime, batch_size: int = SUBSCRIPTION_BATCH_SIZE
) -> Iterator[List[Row]]:
    """Page on the reader and recheck actionable hints together on the writer."""
    from app.db.session import scan_session
    from app.models.kind import Kind

    cursor = 0
    while True:
        with scan_session(db) as reader:
            page = (
                _active_wiki_query(reader, discovery=True)
                .filter(Kind.id > cursor)
                .order_by(Kind.id)
                .limit(batch_size)
                .all()
            )
        if not page:
            break
        cursor = page[-1].id
        if reader is db:
            yield page
        else:
            ids = [row.id for row in page if _action(row, now_utc) != "skip"]
            if ids:
                yield _active_wiki_query(db).filter(Kind.id.in_(ids)).order_by(
                    Kind.id
                ).all()
        if len(page) < batch_size:
            break


def _disable_expired_subscription_if_needed(
    *,
    db: Session,
    plan_id: int,
    now_utc: datetime,
    sync_label: str,
) -> None:
    """Disable a plan only if its current version is still expired."""
    from sqlalchemy.orm.attributes import flag_modified

    from app.models.kind import Kind

    try:
        # Never overwrite a plan from a page snapshot after an intervening edit.
        subscription = (
            db.query(Kind)
            .filter(
                Kind.id == plan_id,
                Kind.kind == "Subscription",
                Kind.is_active == True,
                _wiki_subscription(),
            )
            .populate_existing()
            .with_for_update()
            .first()
        )
        if subscription is None:
            db.commit()
            return
        internal = subscription.json.get("_internal", {})
        if not internal.get("enabled", True) or not _expired(internal, now_utc):
            db.commit()
            return
        internal["enabled"] = False
        subscription.json["_internal"] = internal
        flag_modified(subscription, "json")
        db.commit()
        logger.info(
            f"[subscription_tasks] Subscription {plan_id} has expired and been disabled{sync_label}"
        )
    except Exception as exc:
        logger.error(
            f"[subscription_tasks] Failed to disable expired subscription {plan_id}{sync_label}: {exc}",
            exc_info=True,
        )
        db.rollback()


# Lock timeout for check_due_subscriptions (should be longer than expected execution time)
CHECK_DUE_SUBSCRIPTIONS_LOCK_TIMEOUT = 120  # seconds


@celery_app.task(bind=True, name="app.tasks.subscription_tasks.check_due_subscriptions")
def check_due_subscriptions(self):
    """
    Check Code Wiki plans due for execution.

    This task:
    1. Acquires a distributed lock to avoid duplicate processing across instances
    2. Recovers any stale PENDING executions from previous runs
    3. Queries for enabled subscriptions with next_execution_time <= now (in batches)
    4. Claims each slot via IPC and dispatches its Code Wiki update
    5. Updates next_execution_time for recurring subscriptions

    Runs every FLOW_SCHEDULER_INTERVAL_SECONDS (default: 60 seconds).
    """
    logger.info("[subscription_tasks] Starting check_due_subscriptions cycle")

    if not settings.SUBSCRIPTION_SCHEDULER_ENABLED:
        logger.info(
            "[subscription_tasks] Subscription scheduler is disabled, skipping check_due_subscriptions"
        )
        return {"status": "skipped", "reason": "scheduler_disabled"}

    from app.core.distributed_lock import distributed_lock
    from app.db.session import get_db_session

    # Acquire distributed lock to prevent multiple instances from processing
    with distributed_lock.acquire_context(
        "check_due_code_wiki_subscriptions",
        expire_seconds=CHECK_DUE_SUBSCRIPTIONS_LOCK_TIMEOUT,
    ) as acquired:
        if not acquired:
            logger.info(
                "[subscription_tasks] Another instance is already running check_due_subscriptions, skipping"
            )
            return {"status": "skipped", "reason": "lock_held_by_another_instance"}

        with get_db_session() as db:
            try:
                recovered, cleaned_running = _recover_and_cleanup(db)

                # Use UTC for comparison since next_execution_time is stored in UTC
                now_utc = datetime.now(timezone.utc).replace(tzinfo=None)

                dispatched = 0
                total_due = 0
                skipped_invalid = 0

                last_lock_extend_time = time.time()
                LOCK_EXTEND_INTERVAL = 30  # Extend lock every 30 seconds

                for batch in _iter_active_wiki_batches(db, now_utc):
                    for subscription in batch:
                        action = _action(subscription, now_utc)
                        if action == "expire":
                            _disable_expired_subscription_if_needed(
                                db=db,
                                plan_id=subscription.id,
                                now_utc=now_utc,
                                sync_label="",
                            )
                        if action == "invalid":
                            skipped_invalid += 1
                        if action != "due":
                            continue

                        total_due += 1

                        # Watchdog: extend lock periodically during processing
                        current_time = time.time()
                        if current_time - last_lock_extend_time >= LOCK_EXTEND_INTERVAL:
                            distributed_lock.extend(
                                "check_due_code_wiki_subscriptions",
                                expire_seconds=CHECK_DUE_SUBSCRIPTIONS_LOCK_TIMEOUT,
                            )
                            last_lock_extend_time = current_time
                            logger.debug(
                                f"[subscription_tasks] Extended lock during batch processing "
                                f"(dispatched so far: {dispatched})"
                            )
                        if _claim_and_dispatch_wiki(db, subscription, use_sync=False):
                            SUBSCRIPTION_QUEUE_SIZE.inc()
                            dispatched += 1
                            logger.info(
                                f"[subscription_tasks] Dispatched subscription {subscription.id} ({subscription.name})"
                            )

                    db.commit()

                if skipped_invalid > 0:
                    logger.warning(
                        f"[subscription_tasks] Skipped {skipped_invalid} subscription(s) with invalid trigger config"
                    )

                if total_due == 0:
                    logger.debug(
                        "[subscription_tasks] No subscriptions due for execution"
                    )
                    return {
                        "due_subscriptions": 0,
                        "dispatched": 0,
                        "recovered_pending": recovered,
                        "cleaned_running": cleaned_running,
                    }

                logger.info(
                    f"[subscription_tasks] check_due_subscriptions completed: {dispatched}/{total_due} subscriptions dispatched, {recovered} pending recovered, {cleaned_running} running cleaned"
                )
                return {
                    "due_subscriptions": total_due,
                    "dispatched": dispatched,
                    "recovered_pending": recovered,
                    "cleaned_running": cleaned_running,
                }

            except Exception as e:
                logger.error(
                    f"[subscription_tasks] Error in check_due_subscriptions: {str(e)}",
                    exc_info=True,
                )
                raise


def _is_trigger_config_valid(trigger: Dict[str, Any]) -> bool:
    """Check if subscription trigger configuration is valid.

    Validates minimum interval requirements (default 15 minutes).

    Args:
        trigger: The subscription trigger configuration

    Returns:
        True if trigger config is valid, False otherwise
    """
    from app.core.config import settings

    min_interval = settings.SUBSCRIPTION_MIN_INTERVAL_MINUTES

    trigger_type = trigger.get("type")

    if trigger_type == "interval":
        interval = trigger.get("interval", {})
        if interval.get("unit") == "minutes":
            value = interval.get("value", 1)
            if value < min_interval:
                return False
    elif trigger_type == "cron":
        cron_config = trigger.get("cron", {})
        expression = cron_config.get("expression", "")
        if expression:
            parts = expression.strip().split()
            if len(parts) == 5:
                minute_part = parts[0]
                if minute_part.startswith("*/"):
                    try:
                        interval = int(minute_part[2:])
                        if interval < min_interval:
                            return False
                    except ValueError:
                        pass

    return True


def _recover_and_cleanup(db: Session) -> Tuple[int, int]:
    """Finish writer work before scanning pages on a separate connection."""
    try:
        return _recover_stale_pending_executions(db), _cleanup_stale_running_executions(
            db
        )
    finally:
        # Both routines commit their own writes. Empty reads can still hold a
        # transaction and a writer connection, including after a failed cleanup.
        db.rollback()


def _recover_stale_pending_executions(db: Session) -> int:
    """
    Recover stale PENDING executions that were not dispatched.

    This handles the case where:
    1. A BackgroundExecution was created with PENDING status
    2. The service crashed before dispatch_background_execution was called
    3. The execution is now orphaned

    Uses SELECT FOR UPDATE SKIP LOCKED to prevent race conditions.

    Args:
        db: Database session

    Returns:
        Number of recovered executions
    """
    from app.models.kind import Kind
    from app.models.subscription import BackgroundExecution
    from app.schemas.subscription import (
        BackgroundExecutionStatus,
    )

    try:
        # Find PENDING executions older than threshold (likely orphaned)
        stale_threshold = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
            hours=settings.FLOW_STALE_PENDING_HOURS
        )

        # Use FOR UPDATE SKIP LOCKED to prevent race conditions
        stale_executions = (
            db.query(BackgroundExecution)
            .filter(
                _wiki_execution(BackgroundExecution),
                BackgroundExecution.status == BackgroundExecutionStatus.PENDING.value,
                BackgroundExecution.created_at < stale_threshold,
                BackgroundExecution.task_id == 0,  # Never linked to a task
            )
            .with_for_update(skip_locked=True)
            .limit(50)
            .all()
        )

        if not stale_executions:
            return 0

        logger.info(
            f"[subscription_tasks] Found {len(stale_executions)} stale PENDING executions to recover "
            f"(threshold: {settings.FLOW_STALE_PENDING_HOURS}h, before {stale_threshold})"
        )

        recovered = 0
        for execution in stale_executions:
            try:
                # Calculate how long it's been pending
                pending_duration = (
                    datetime.now(timezone.utc).replace(tzinfo=None)
                    - execution.created_at
                )
                pending_hours = pending_duration.total_seconds() / 3600

                # Get the subscription
                subscription = (
                    db.query(Kind)
                    .filter(
                        Kind.id == execution.subscription_id,
                        Kind.kind == "Subscription",
                        Kind.is_active == True,
                    )
                    .first()
                )

                if not subscription:
                    # Subscription was deleted, mark execution as CANCELLED
                    execution.status = BackgroundExecutionStatus.CANCELLED.value
                    execution.error_message = (
                        "Subscription was deleted while execution was pending"
                    )
                    execution.updated_at = datetime.now(timezone.utc).replace(
                        tzinfo=None
                    )
                    db.commit()
                    logger.warning(
                        f"[subscription_tasks] Cancelled orphaned PENDING execution {execution.id}: "
                        f"subscription_id={execution.subscription_id} was deleted, pending_hours={pending_hours:.1f}h"
                    )
                    continue

                # Mark as RUNNING before dispatch to prevent duplicate recovery
                execution.status = BackgroundExecutionStatus.RUNNING.value
                execution.started_at = datetime.now(timezone.utc).replace(tzinfo=None)
                execution.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
                db.commit()

                _send_wiki_execution(subscription.id, execution.id, use_sync=False)
                recovered += 1

                logger.info(
                    f"[subscription_tasks] Recovered stale PENDING execution {execution.id}: "
                    f"subscription_id={subscription.id}, subscription_name={subscription.name}, "
                    f"pending_hours={pending_hours:.1f}h, re-dispatched"
                )

            except Exception as e:
                logger.error(
                    f"[subscription_tasks] Failed to recover execution {execution.id}: {e}",
                    exc_info=True,
                )
                db.rollback()
                continue

        return recovered

    except Exception as e:
        db.rollback()
        logger.error(
            f"[subscription_tasks] Error recovering stale executions: {e}",
            exc_info=True,
        )
        return 0


def _cancel_timed_out_code_wiki_tasks(
    db: Session, tasks_to_cancel: List[Tuple[int, int]]
) -> None:
    """Cancel downstream tasks only after execution failures have been committed."""
    if not tasks_to_cancel:
        return
    from app.ipc import launch

    for task_id, user_id in tasks_to_cancel:
        try:
            asyncio.run(launch.cancel(db, task_id=task_id, user_id=user_id))
        except Exception as exc:
            logger.warning(
                "[subscription_tasks] Failed to cancel timed-out Code Wiki task %s: %s",
                task_id,
                exc,
            )


def _cleanup_stale_running_executions(db: Session) -> int:
    """
    Cleanup stale RUNNING executions that have been stuck for too long.

    This handles the case where:
    1. A BackgroundExecution was started (RUNNING status)
    2. The executor/chat_shell never completed or failed to callback
    3. The execution is now stuck in RUNNING forever

    Uses FLOW_STALE_RUNNING_HOURS from settings (default 3 hours). Code Wiki scheduled
    updates use their subscription timeout so the launcher and downstream Task share
    one logical execution deadline.

    Args:
        db: Database session

    Returns:
        Number of cleaned up executions
    """
    from app.models.subscription import BackgroundExecution
    from app.schemas.subscription import BackgroundExecutionStatus
    from app.services.knowledge.code_wiki.subscription_integration import (
        execution_timeout_policy,
    )

    try:
        stale_threshold = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
            hours=settings.FLOW_STALE_RUNNING_HOURS
        )

        stale_executions = (
            db.query(BackgroundExecution)
            .filter(
                _wiki_execution(BackgroundExecution),
                BackgroundExecution.status == BackgroundExecutionStatus.RUNNING.value,
                BackgroundExecution.started_at < stale_threshold,
            )
            .limit(50)
            .all()
        )

        if not stale_executions:
            return 0

        logger.info(
            f"[subscription_tasks] Found {len(stale_executions)} stale RUNNING executions to cleanup "
            f"(threshold: {settings.FLOW_STALE_RUNNING_HOURS}h, before {stale_threshold})"
        )

        cleaned = 0
        code_wiki_tasks_to_cancel: List[Tuple[int, int]] = []
        for execution in stale_executions:
            try:
                running_duration = (
                    datetime.now(timezone.utc).replace(tzinfo=None)
                    - execution.started_at
                )
                running_hours = running_duration.total_seconds() / 3600
                policy = execution_timeout_policy(
                    db,
                    execution,
                    default_hours=settings.FLOW_STALE_RUNNING_HOURS,
                    running_hours=running_hours,
                )
                threshold_hours = policy.threshold_hours
                if running_hours <= threshold_hours:
                    continue
                if policy.task_to_cancel:
                    code_wiki_tasks_to_cancel.append(policy.task_to_cancel)

                execution.status = BackgroundExecutionStatus.FAILED.value
                execution.error_message = (
                    f"Execution timed out after {running_hours:.1f} hour(s) "
                    f"(stuck in RUNNING state, threshold: {threshold_hours}h)"
                )
                execution.completed_at = datetime.now(timezone.utc).replace(tzinfo=None)
                execution.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
                cleaned += 1

                logger.warning(
                    f"[subscription_tasks] Cleaned stale RUNNING execution {execution.id}: "
                    f"subscription_id={execution.subscription_id}, task_id={execution.task_id}, "
                    f"started_at={execution.started_at}, running_hours={running_hours:.1f}h, "
                    f"reason=exceeded {threshold_hours}h threshold"
                )

            except Exception as e:
                logger.error(
                    f"[subscription_tasks] Failed to cleanup execution {execution.id}: {e}",
                    exc_info=True,
                )
                continue

        db.commit()
        _cancel_timed_out_code_wiki_tasks(db, code_wiki_tasks_to_cancel)
        return cleaned

    except Exception as e:
        logger.error(
            f"[subscription_tasks] Error cleaning up stale RUNNING executions: {e}",
            exc_info=True,
        )
        return 0


def check_due_subscriptions_sync():
    """
    Synchronous version of check_due_subscriptions for non-Celery backends.

    This function performs the same logic as the Celery task but:
    - Executes synchronously (not as a Celery task)
    - Used by APScheduler and XXL-JOB backends
    - Starts the Code Wiki update in a worker thread
    """
    logger.info("[subscription_tasks] Starting check_due_subscriptions_sync cycle")

    if not settings.SUBSCRIPTION_SCHEDULER_ENABLED:
        logger.info(
            "[subscription_tasks] Subscription scheduler is disabled, skipping check_due_subscriptions_sync"
        )
        return {"status": "skipped", "reason": "scheduler_disabled"}

    from app.db.session import get_db_session

    with get_db_session() as db:
        try:
            recovered, cleaned_running = _recover_and_cleanup(db)

            # Use UTC for comparison since next_execution_time is stored in UTC
            now_utc = datetime.now(timezone.utc).replace(tzinfo=None)

            dispatched = 0
            total_due = 0
            skipped_invalid = 0
            for batch in _iter_active_wiki_batches(db, now_utc):
                for subscription in batch:
                    action = _action(subscription, now_utc)
                    if action == "expire":
                        _disable_expired_subscription_if_needed(
                            db=db,
                            plan_id=subscription.id,
                            now_utc=now_utc,
                            sync_label=" (sync)",
                        )
                    if action == "invalid":
                        skipped_invalid += 1
                    if action != "due":
                        continue

                    total_due += 1

                    if _claim_and_dispatch_wiki(db, subscription, use_sync=True):
                        SUBSCRIPTION_QUEUE_SIZE.inc()
                        dispatched += 1
                        logger.info(
                            f"[subscription_tasks] Dispatched subscription {subscription.id} ({subscription.name}) (sync)"
                        )

                db.commit()

            if skipped_invalid > 0:
                logger.warning(
                    f"[subscription_tasks] Skipped {skipped_invalid} subscription(s) with invalid trigger config (sync)"
                )

            if total_due == 0:
                logger.debug(
                    "[subscription_tasks] No subscriptions due for execution (sync)"
                )
                return {
                    "due_subscriptions": 0,
                    "dispatched": 0,
                    "recovered_pending": recovered,
                    "cleaned_running": cleaned_running,
                }

            logger.info(
                f"[subscription_tasks] check_due_subscriptions_sync completed: {dispatched}/{total_due} subscriptions dispatched, {recovered} pending recovered, {cleaned_running} running cleaned"
            )
            return {
                "due_subscriptions": total_due,
                "dispatched": dispatched,
                "recovered_pending": recovered,
                "cleaned_running": cleaned_running,
            }

        except Exception as e:
            logger.error(
                f"[subscription_tasks] Error in check_due_subscriptions_sync: {str(e)}",
                exc_info=True,
            )
            raise
