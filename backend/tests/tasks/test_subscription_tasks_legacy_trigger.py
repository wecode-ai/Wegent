# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Regression tests for subscription_tasks with legacy invalid trigger config."""

import ssl
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.subscription import BackgroundExecution
from app.models.user import User
from app.models.wiki import WikiGeneration, WikiGenerationStatus, WikiGenerationType
from app.tasks.subscription_tasks import (
    SUBSCRIPTION_BATCH_SIZE,
    _action,
    _cleanup_stale_running_executions,
    _disable_expired_subscription_if_needed,
    _iter_active_wiki_batches,
    _recover_stale_pending_executions,
    check_due_subscriptions,
    check_due_subscriptions_sync,
)


def test_sync_code_wiki_dispatch_captures_trace_context() -> None:
    from app.tasks import subscription_tasks

    with (
        patch("threading.Thread") as thread,
        patch.object(
            subscription_tasks,
            "capture_trace_context",
            return_value={"traceparent": "context"},
        ),
    ):
        subscription_tasks._send_wiki_execution(12, 34, use_sync=True)

    thread.assert_called_once_with(
        target=subscription_tasks._run_code_wiki_scheduled_update,
        args=(12, 34),
        kwargs={"trace_context": {"traceparent": "context"}},
        daemon=True,
    )
    thread.return_value.start.assert_called_once()


def test_code_wiki_execution_uses_subscription_timeout(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.ipc import launch

    cancel_task = AsyncMock(return_value=True)
    monkeypatch.setattr(launch, "cancel", cancel_task)
    plan = Kind(
        user_id=test_user.id,
        kind="Subscription",
        name="wiki-plan",
        namespace="default",
        is_active=True,
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Subscription",
            "metadata": {"name": "wiki-plan", "namespace": "default"},
            "spec": {
                "displayName": "Wiki plan",
                "taskType": "execution",
                "visibility": "private",
                "trigger": {
                    "type": "interval",
                    "interval": {"value": 1, "unit": "days"},
                },
                "teamRef": {"name": "code-wiki-team", "namespace": "default"},
                "promptTemplate": "update",
                "retryCount": 0,
                "timeoutSeconds": 21600,
                "enabled": True,
                "executionTarget": {"type": "managed"},
                "codeWikiRef": {
                    "id": 99,
                    "name": "wiki",
                    "namespace": "default",
                    "userId": test_user.id,
                },
            },
            "status": {},
            "_internal": {},
        },
    )
    test_db.add(plan)
    test_db.flush()
    runner = User(
        user_name="scheduled-wiki-runner",
        email="scheduled-wiki-runner@example.com",
        password_hash="x",
        is_active=True,
    )
    test_db.add(runner)
    test_db.flush()
    execution = BackgroundExecution(
        user_id=test_user.id,
        subscription_id=plan.id,
        task_id=123,
        trigger_type="interval",
        trigger_reason="scheduled",
        prompt="check wiki",
        status="RUNNING",
        started_at=datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=4),
    )
    test_db.add(execution)
    test_db.add(
        WikiGeneration(
            project_id=0,
            kind_id=99,
            user_id=runner.id,
            task_id=execution.task_id,
            team_id=0,
            generation_type=WikiGenerationType.FULL,
            source_snapshot={},
            status=WikiGenerationStatus.RUNNING,
            completed_at=datetime(1970, 1, 1),
        )
    )
    test_db.commit()

    assert _cleanup_stale_running_executions(test_db) == 0
    assert execution.status == "RUNNING"
    cancel_task.assert_not_awaited()

    execution.started_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(
        hours=7
    )
    test_db.commit()

    async def cancel_after_commit(*args, **kwargs):
        commit.assert_called_once()
        assert execution.status == "FAILED"
        return True

    cancel_task.side_effect = cancel_after_commit
    with patch.object(test_db, "commit", wraps=test_db.commit) as commit:
        assert _cleanup_stale_running_executions(test_db) == 1
    assert execution.status == "FAILED"
    cancel_task.assert_awaited_once_with(test_db, task_id=123, user_id=runner.id)


def test_timeout_policy_preserves_ordinary_subscription_deadline() -> None:
    from app.services.knowledge.code_wiki.subscription_integration import (
        execution_timeout_policy,
    )

    db = MagicMock()
    db.get.return_value = SimpleNamespace(kind="Subscription", json={"spec": {}})
    policy = execution_timeout_policy(
        db,
        SimpleNamespace(subscription_id=12, task_id=123),
        default_hours=3,
        running_hours=7,
    )
    assert policy.threshold_hours == 3
    assert policy.task_to_cancel is None
    db.query.assert_not_called()


def test_timed_out_task_cancellation_continues_after_a_failure() -> None:
    from app.ipc import launch
    from app.tasks.subscription_tasks import _cancel_timed_out_code_wiki_tasks

    db = MagicMock()
    with patch.object(
        launch,
        "cancel",
        new=AsyncMock(side_effect=[RuntimeError("unavailable"), True]),
    ) as cancel:
        _cancel_timed_out_code_wiki_tasks(db, [(123, 1), (124, 2)])
    assert cancel.await_count == 2
    db.commit.assert_not_called()


def test_recovery_uses_the_code_wiki_dispatcher(
    test_db: Session, test_user: User
) -> None:
    from app.core.config import settings

    plan = Kind(
        user_id=test_user.id,
        kind="Subscription",
        name="wiki-plan-recovery",
        namespace="default",
        is_active=True,
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Subscription",
            "metadata": {"name": "wiki-plan-recovery", "namespace": "default"},
            "spec": {
                "displayName": "Wiki plan",
                "taskType": "execution",
                "visibility": "private",
                "trigger": {
                    "type": "interval",
                    "interval": {"value": 1, "unit": "days"},
                },
                "teamRef": {"name": "code-wiki-team", "namespace": "default"},
                "promptTemplate": "update",
                "retryCount": 0,
                "timeoutSeconds": 21600,
                "enabled": True,
                "executionTarget": {"type": "managed"},
                "codeWikiRef": {
                    "id": 99,
                    "name": "wiki",
                    "namespace": "default",
                    "userId": test_user.id,
                },
            },
            "status": {},
            "_internal": {},
        },
    )
    test_db.add(plan)
    test_db.flush()
    execution = BackgroundExecution(
        user_id=test_user.id,
        subscription_id=plan.id,
        task_id=0,
        trigger_type="interval",
        trigger_reason="scheduled",
        prompt="check wiki",
        status="PENDING",
        created_at=datetime.now(timezone.utc).replace(tzinfo=None)
        - timedelta(hours=settings.FLOW_STALE_PENDING_HOURS + 1),
    )
    test_db.add(execution)
    test_db.commit()

    with (
        patch(
            "app.tasks.subscription_tasks.execute_code_wiki_scheduled_update.delay"
        ) as dispatch,
    ):
        assert _recover_stale_pending_executions(test_db) == 1

    test_db.refresh(execution)
    assert execution.status == "RUNNING"
    dispatch.assert_called_once_with(plan.id, execution.id)


@pytest.fixture(autouse=True)
def enable_subscription_scheduler(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "SUBSCRIPTION_SCHEDULER_ENABLED", True)


def test_check_due_subscriptions_skips_before_lock_when_scheduler_disabled(
    monkeypatch,
):
    from app.core.config import settings

    monkeypatch.setattr(
        settings, "SUBSCRIPTION_SCHEDULER_ENABLED", False, raising=False
    )

    with patch("app.core.distributed_lock.distributed_lock.acquire_context") as acquire:
        result = check_due_subscriptions.run()

    assert result == {"status": "skipped", "reason": "scheduler_disabled"}
    acquire.assert_not_called()


def test_check_due_subscriptions_sync_skips_before_db_when_scheduler_disabled(
    monkeypatch,
):
    from app.core.config import settings

    monkeypatch.setattr(
        settings, "SUBSCRIPTION_SCHEDULER_ENABLED", False, raising=False
    )

    with patch("app.db.session.get_db_session") as mock_session:
        result = check_due_subscriptions_sync()

    assert result == {"status": "skipped", "reason": "scheduler_disabled"}
    mock_session.assert_not_called()


class _RecordingSubscriptionQuery:
    def __init__(self):
        self.limit_values = []
        self.offset_values = []
        self.order_by_calls = 0

    def filter(self, *args, **kwargs):
        return self

    def order_by(self, *args, **kwargs):
        self.order_by_calls += 1
        return self

    def limit(self, value):
        self.limit_values.append(value)
        return self

    def offset(self, value):
        self.offset_values.append(value)
        return self

    def all(self):
        return []


class _RecordingKeysetSubscriptionQuery:
    def __init__(self):
        self.limit_values = []
        self.offset_called = False
        self.order_by_calls = 0

    def filter(self, *args, **kwargs):
        return self

    def order_by(self, *args, **kwargs):
        self.order_by_calls += 1
        return self

    def limit(self, value):
        self.limit_values.append(value)
        return self

    def offset(self, value):
        self.offset_called = True
        return self

    def all(self):
        return []


def test_check_due_subscriptions_sync_queries_active_subscriptions_in_pages():
    query = _RecordingKeysetSubscriptionQuery()
    db = MagicMock()
    db.query.return_value = query

    with (
        patch(
            "app.tasks.subscription_tasks._recover_stale_pending_executions",
            return_value=0,
        ),
        patch(
            "app.tasks.subscription_tasks._cleanup_stale_running_executions",
            return_value=0,
        ),
        patch("app.db.session.get_db_session") as mock_session,
    ):
        mock_session.return_value.__enter__ = MagicMock(return_value=db)
        mock_session.return_value.__exit__ = MagicMock(return_value=False)

        result = check_due_subscriptions_sync()

    assert result["due_subscriptions"] == 0
    assert query.order_by_calls == 1
    assert query.limit_values == [SUBSCRIPTION_BATCH_SIZE]
    assert query.offset_called is False


def test_check_due_subscriptions_queries_active_subscriptions_in_pages():
    query = _RecordingKeysetSubscriptionQuery()
    db = MagicMock()
    db.query.return_value = query
    lock_context = MagicMock()
    lock_context.__enter__.return_value = True
    lock_context.__exit__.return_value = False

    with (
        patch(
            "app.tasks.subscription_tasks._recover_stale_pending_executions",
            return_value=0,
        ),
        patch(
            "app.tasks.subscription_tasks._cleanup_stale_running_executions",
            return_value=0,
        ),
        patch("app.core.distributed_lock.distributed_lock.acquire_context") as acquire,
        patch("app.db.session.get_db_session") as mock_session,
    ):
        acquire.return_value = lock_context
        mock_session.return_value.__enter__ = MagicMock(return_value=db)
        mock_session.return_value.__exit__ = MagicMock(return_value=False)

        result = check_due_subscriptions.run()

    assert result["due_subscriptions"] == 0
    assert query.order_by_calls == 1
    assert query.limit_values == [SUBSCRIPTION_BATCH_SIZE]
    assert query.offset_called is False


def _wiki_plan(index: int, enabled: bool = True) -> Kind:
    return Kind(
        id=index,
        user_id=1,
        name=f"plan-{index}",
        namespace="default",
        kind="Subscription",
        is_active=True,
        json={
            "spec": {"codeWikiRef": {"id": 9}, "trigger": {"type": "interval"}},
            "_internal": {
                "enabled": enabled,
                "trigger_type": "interval",
                "next_execution_time": "2026-01-01T00:00:00",
            },
        },
    )


@pytest.mark.parametrize("count, queries", [(1, 1), (101, 2)])
def test_wiki_pages_stop_on_short_page(
    test_db: Session, monkeypatch: pytest.MonkeyPatch, count: int, queries: int
) -> None:
    from app.core.config import settings

    monkeypatch.setattr(settings, "DATABASE_SLAVE_URL", None)
    test_db.add_all(_wiki_plan(i) for i in range(1, count + 1))
    test_db.flush()
    statements = []
    connection = test_db.connection()
    event.listen(
        connection, "before_cursor_execute", lambda *args: statements.append(args[2])
    )
    ids = [
        row.id
        for batch in _iter_active_wiki_batches(test_db, datetime(2026, 1, 2))
        for row in batch
    ]
    assert ids == list(range(1, count + 1))
    assert len(statements) == queries


@pytest.mark.parametrize(
    "mode, verify_mode, check_hostname",
    [
        ("disabled", None, False),
        ("preferred", ssl.CERT_NONE, False),
        ("required", ssl.CERT_NONE, False),
        ("verify_ca", ssl.CERT_REQUIRED, False),
        ("verify_identity", ssl.CERT_REQUIRED, True),
    ],
)
def test_wiki_replica_ssl_mode(monkeypatch, mode, verify_mode, check_hostname):
    from pymysql.connections import Connection

    from app.db.session import _replica_engine

    class BeforeNetwork(Exception):
        pass

    def inspect_connection(connection, *args, **kwargs):
        assert connection.db == "wiki"
        assert connection.port == 3307
        assert connection.ssl is (verify_mode is not None)
        if connection.ssl:
            assert connection.ctx.verify_mode == verify_mode
            assert connection.ctx.check_hostname is check_hostname
        if mode in {"required", "verify_ca", "verify_identity"}:
            from pymysql.err import OperationalError

            connection.server_capabilities = 0
            with pytest.raises(OperationalError) as failure:
                connection._request_authentication()
            assert failure.value.args[0] == 2026
        raise BeforeNetwork

    monkeypatch.setattr(Connection, "connect", inspect_connection)
    engine = _replica_engine(
        f"mysql://reader@localhost:3307/wiki?charset=utf8mb4&ssl-mode={mode}"
    )
    try:
        with pytest.raises(BeforeNetwork):
            engine.connect()
    finally:
        engine.dispose()
        _replica_engine.cache_clear()


def test_wiki_replica_candidates_are_rechecked_together(
    test_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.config import settings
    from app.db import session

    engine = create_engine("sqlite://")
    Kind.__table__.create(engine)
    with Session(engine) as replica:
        replica.add_all(
            [_wiki_plan(1), _wiki_plan(2), _wiki_plan(3), _wiki_plan(4, False)]
        )
        replica.commit()
    test_db.add_all([_wiki_plan(1), _wiki_plan(2, False), _wiki_plan(4)])
    test_db.flush()
    monkeypatch.setattr(settings, "DATABASE_SLAVE_URL", "sqlite://")
    monkeypatch.setattr(session, "_replica_engine", lambda url: engine)
    statements = []
    event.listen(
        test_db.connection(),
        "before_cursor_execute",
        lambda *args: statements.append(args[2]),
    )
    now = datetime(2026, 1, 2)

    due = [
        row.id
        for batch in _iter_active_wiki_batches(test_db, now)
        for row in batch
        if _action(row, now) == "due"
    ]
    assert due == [1]
    assert len(statements) == 1


def test_disable_expired_subscription_commit_error_rolls_back_and_skips_item(
    test_db: Session,
) -> None:
    subscription = _wiki_plan(123)
    subscription.json["_internal"]["expires_at"] = "2020-01-01T00:00:00+00:00"
    test_db.add(subscription)
    test_db.commit()

    with (
        patch.object(test_db, "commit", side_effect=RuntimeError("deadlock")) as commit,
        patch.object(test_db, "rollback", wraps=test_db.rollback) as rollback,
    ):
        _disable_expired_subscription_if_needed(
            db=test_db,
            plan_id=subscription.id,
            now_utc=datetime(2026, 1, 1),
            sync_label="",
        )

    commit.assert_called_once()
    rollback.assert_called_once()
    assert subscription.json["_internal"]["enabled"] is True
