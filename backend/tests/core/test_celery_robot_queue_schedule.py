import importlib

from celery.schedules import crontab

from app.core.celery_app import build_beat_schedule, celery_app
from app.core.config import settings


def test_robot_queue_scan_expires_before_it_can_form_a_backlog() -> None:
    schedule = celery_app.conf.beat_schedule["scan-robot-queue"]

    assert schedule["schedule"] == float(settings.ROBOT_QUEUE_SCAN_INTERVAL_SECONDS)
    assert schedule["options"] == {
        "expires": float(settings.ROBOT_QUEUE_SCAN_INTERVAL_SECONDS),
        "priority": 0,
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


def test_web_refresh_runs_daily_at_0300_beijing_time_when_enabled(monkeypatch) -> None:
    monkeypatch.setattr(settings, "SCHEDULED_TASKS_ENABLED", True)
    monkeypatch.setattr(settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", False)
    assert "refresh-web-documents" not in build_beat_schedule()

    monkeypatch.setattr(settings, "WEB_AUTO_UPDATE_SCHEDULE_ENABLED", True)
    schedule = build_beat_schedule()["refresh-web-documents"]
    module = "app.tasks.web_auto_update_tasks"
    importlib.import_module(module)
    assert module in celery_app.conf.include
    assert schedule["task"] == f"{module}.scan_web_documents"
    assert schedule["task"] in celery_app.tasks
    assert schedule["schedule"].hour == {19}
    assert schedule["schedule"].minute == {0}
    assert schedule["options"] == {"expires": 24 * 60 * 60}
