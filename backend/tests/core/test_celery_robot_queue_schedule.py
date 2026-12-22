import importlib

from celery.schedules import crontab

from app.core.celery_app import build_beat_schedule, celery_app
from app.core.config import settings


def test_python_beat_only_keeps_wiki_and_knowledge_schedules(monkeypatch):
    monkeypatch.setattr(settings, "SCHEDULED_TASKS_ENABLED", True)
    schedule = build_beat_schedule()
    assert "check-due-subscriptions" in schedule
    assert "scan-stale-index-tasks" in schedule
    assert not schedule.keys() & {
        "scan-robot-queue",
        "check-due-project-automations",
        "check-pending-project-incoming-events",
        "check-due-project-event-subscriptions",
        "sync-plugin-upstreams",
    }


def test_knowledge_attachment_orphan_cleanup_is_scheduled() -> None:
    schedule = celery_app.conf.beat_schedule["cleanup-knowledge-attachment-orphans"]

    assert schedule == {
        "task": "app.tasks.knowledge_tasks.cleanup_knowledge_attachment_orphans",
        "schedule": float(settings.KNOWLEDGE_ATTACHMENT_ORPHAN_SCAN_INTERVAL_SECONDS),
    }


def test_beat_schedule_is_empty_when_scheduled_tasks_are_disabled(monkeypatch) -> None:
    monkeypatch.setattr(settings, "SCHEDULED_TASKS_ENABLED", False)

    assert build_beat_schedule() == {}


def test_every_scheduled_task_is_registered_by_its_declaring_module(
    monkeypatch,
) -> None:
    monkeypatch.setattr(settings, "SCHEDULED_TASKS_ENABLED", True)

    for entry in build_beat_schedule().values():
        task_name = entry["task"]
        importlib.import_module(task_name.rsplit(".", 1)[0])
        assert task_name in celery_app.tasks


def test_dingtalk_sync_schedule_stays_off_until_an_environment_opts_in(
    monkeypatch,
) -> None:
    monkeypatch.setattr(settings, "SCHEDULED_TASKS_ENABLED", True)

    assert "sync-dingtalk-copies" not in build_beat_schedule()


def test_dingtalk_sync_runs_daily_at_0200_beijing_time(monkeypatch) -> None:
    monkeypatch.setattr(settings, "SCHEDULED_TASKS_ENABLED", True)
    monkeypatch.setattr(settings, "DINGTALK_SYNC_SCHEDULE_ENABLED", True)
    schedule = build_beat_schedule()["sync-dingtalk-copies"]
    module = "app.tasks.dingtalk_auto_sync_tasks"
    assert module in celery_app.conf.include
    assert schedule["task"] == f"{module}.scan_dingtalk_copies"
    assert schedule["options"] == {"expires": 24 * 60 * 60}

    # Celery evaluates the crontab in UTC: 18:00 UTC is 02:00 Asia/Shanghai.
    cron = schedule["schedule"]
    assert isinstance(cron, crontab)
    assert cron.hour == {18}
    assert cron.minute == {0}


def test_worker_retires_only_rust_periodic_scanners(monkeypatch):
    from types import SimpleNamespace

    from app.core import celery_app as module

    tasks = dict.fromkeys(module._RUST_PERIODIC_TASKS, object())
    tasks.update(
        {
            "app.tasks.subscription_tasks.check_due_subscriptions": object(),
            "app.tasks.knowledge_tasks.scan_stale_index_tasks": object(),
            "app.tasks.collaboration_tasks.reindex_issue_change_request_badges": object(),
        }
    )
    app = SimpleNamespace(tasks=tasks)
    monkeypatch.setattr(module, "celery_app", app)
    module.retire_rust_periodic_tasks(SimpleNamespace(app=app))
    assert set(tasks) == {
        "app.tasks.subscription_tasks.check_due_subscriptions",
        "app.tasks.knowledge_tasks.scan_stale_index_tasks",
        "app.tasks.collaboration_tasks.reindex_issue_change_request_badges",
    }
