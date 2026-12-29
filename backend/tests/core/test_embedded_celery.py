# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import os
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

from celery.platforms import EX_OK

from app.core import celery_app, embedded_celery, local_shutdown


def test_prepare_embedded_worker_environment_disables_celery_dummy_proxy(
    monkeypatch,
) -> None:
    monkeypatch.setattr(embedded_celery.sys, "platform", "darwin")
    monkeypatch.setenv("celery_dummy_proxy", "set_by_celeryd")

    embedded_celery._prepare_embedded_worker_environment()

    assert os.environ["celery_dummy_proxy"] == ""


def test_prepare_embedded_worker_environment_preserves_other_platforms(
    monkeypatch,
) -> None:
    monkeypatch.setattr(embedded_celery.sys, "platform", "linux")
    monkeypatch.setenv("celery_dummy_proxy", "existing")

    embedded_celery._prepare_embedded_worker_environment()

    assert os.environ["celery_dummy_proxy"] == "existing"


def test_stop_embedded_celery_wakes_beat_sleep_and_signals_worker(
    monkeypatch,
) -> None:
    ticked = threading.Event()
    synced = threading.Event()
    lock_released = threading.Event()

    class _DummyScheduler:
        lock = SimpleNamespace(release=lock_released.set)

        def tick(self) -> float:
            ticked.set()
            return 60.0

        def should_sync(self) -> bool:
            return False

    service = object.__new__(embedded_celery._InterruptibleBeatService)
    service._is_shutdown = threading.Event()
    service._is_stopped = threading.Event()
    service.scheduler = _DummyScheduler()
    service.sync = synced.set

    embedded_celery._shutdown_event.clear()
    monkeypatch.setattr(embedded_celery.worker_state, "should_stop", None)
    monkeypatch.setattr(embedded_celery, "_beat_service", service)

    beat_thread = threading.Thread(target=service.start, daemon=True)
    monkeypatch.setattr(embedded_celery, "_beat_thread", beat_thread)
    monkeypatch.setattr(embedded_celery, "_worker_thread", None)

    beat_thread.start()
    assert ticked.wait(timeout=2.0)

    started = time.monotonic()
    embedded_celery.stop_embedded_celery(timeout=4.0)
    elapsed = time.monotonic() - started

    assert not beat_thread.is_alive()
    assert elapsed < 1.0
    assert synced.is_set()
    assert lock_released.is_set()
    assert embedded_celery.worker_state.should_stop == EX_OK


def test_run_worker_restarts_with_backoff_until_shutdown(monkeypatch) -> None:
    stop_event = threading.Event()
    attempts = 0
    waits: list[float] = []
    clock = iter([10.0, 11.0, 20.0, 21.0, 30.0, 95.0, 100.0, 101.0])
    reset_calls = 0

    def fake_worker_main(argv):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return None  # Celery.worker_main returns None after Click Exit
        if attempts == 2:
            raise SystemExit(1)
        if attempts == 3:
            raise RuntimeError("BUSY Redis is busy running a script")
        stop_event.set()
        return None

    def fake_wait(delay: float) -> bool:
        waits.append(delay)
        return stop_event.is_set()

    def fake_reset() -> None:
        nonlocal reset_calls
        reset_calls += 1

    monkeypatch.setattr(embedded_celery.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(stop_event, "wait", fake_wait)
    monkeypatch.setattr(embedded_celery, "_reset_celery_worker_state", fake_reset)

    app = SimpleNamespace(worker_main=fake_worker_main)
    embedded_celery._run_worker(app, stop_event)

    assert attempts == 4
    assert reset_calls == 4
    # 1st exit after 1s -> 1.0s; 2nd exit after 1s -> 2.0s;
    # 3rd exit after 65s (>= 60s stable run) -> backoff resets to 1.0s.
    assert waits == [1.0, 2.0, 1.0]


def test_run_worker_stops_immediately_when_shutdown_requested_during_backoff(
    monkeypatch,
) -> None:
    stop_event = threading.Event()
    attempts = 0

    def fake_worker_main(argv):
        nonlocal attempts
        attempts += 1
        raise RuntimeError("transient broker error")

    def fake_wait(delay: float) -> bool:
        stop_event.set()
        return True

    monkeypatch.setattr(stop_event, "wait", fake_wait)
    monkeypatch.setattr(embedded_celery, "_reset_celery_worker_state", lambda: None)

    app = SimpleNamespace(worker_main=fake_worker_main)
    embedded_celery._run_worker(app, stop_event)

    assert attempts == 1


def test_run_beat_restarts_with_backoff_until_shutdown(monkeypatch) -> None:
    stop_event = threading.Event()
    attempts = 0
    waits: list[float] = []
    created_beats = []

    class FakeEmbeddedBeat:
        def __init__(self, app, loglevel, stop_event=None):
            self.app = app
            self.loglevel = loglevel
            self.stop_event = stop_event
            created_beats.append(self)

        def run(self):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("transient beat error")
            stop_event.set()

    def fake_wait(delay: float) -> bool:
        waits.append(delay)
        return stop_event.is_set()

    monkeypatch.setattr(embedded_celery, "_EmbeddedBeat", FakeEmbeddedBeat)
    monkeypatch.setattr(stop_event, "wait", fake_wait)

    embedded_celery._run_beat(MagicMock(), stop_event)

    assert attempts == 2
    assert len(created_beats) == 2
    assert all(beat.stop_event is stop_event for beat in created_beats)
    assert waits == [1.0]
    assert embedded_celery._beat_service is None


def test_embedded_worker_unexpected_exit_does_not_mark_process_local_shutdown(
    monkeypatch,
) -> None:
    local_shutdown.reset_local_shutdown()
    monkeypatch.setattr(embedded_celery, "_embedded_mode_active", True)
    monkeypatch.setattr(embedded_celery, "_shutdown_event", threading.Event())
    embedded_celery._shutdown_event.clear()

    try:
        celery_app.mark_celery_worker_local_shutdown()
        assert local_shutdown.is_local_shutdown() is False

        # Once embedded shutdown is explicitly requested, marking local shutdown proceeds.
        embedded_celery._shutdown_event.set()
        celery_app.mark_celery_worker_local_shutdown()
        assert local_shutdown.is_local_shutdown() is True
    finally:
        embedded_celery._shutdown_event.clear()
        local_shutdown.reset_local_shutdown()


def test_standalone_worker_exit_still_marks_process_local_shutdown(
    monkeypatch,
) -> None:
    local_shutdown.reset_local_shutdown()
    monkeypatch.setattr(embedded_celery, "_embedded_mode_active", False)
    embedded_celery._shutdown_event.clear()

    try:
        celery_app.mark_celery_worker_local_shutdown()
        assert local_shutdown.is_local_shutdown() is True
    finally:
        local_shutdown.reset_local_shutdown()


def test_is_celery_running_reflects_worker_ready_and_crash_loop(monkeypatch) -> None:
    alive = SimpleNamespace(is_alive=lambda: True)
    monkeypatch.setattr(embedded_celery, "_worker_thread", alive)
    monkeypatch.setattr(embedded_celery, "_beat_thread", alive)
    monkeypatch.setattr(embedded_celery, "_last_worker_error", None)
    monkeypatch.setattr(embedded_celery, "_last_beat_error", None)
    embedded_celery._worker_ready.clear()
    embedded_celery._beat_running.clear()

    assert embedded_celery.is_celery_running() is False

    embedded_celery.mark_embedded_worker_ready()
    assert embedded_celery.is_celery_running() is False

    embedded_celery._beat_running.set()
    assert embedded_celery.is_celery_running() is True

    # Unexpected worker shutdown clears readiness during crash/backoff.
    monkeypatch.setattr(embedded_celery, "_embedded_mode_active", True)
    monkeypatch.setattr(embedded_celery, "_shutdown_event", threading.Event())
    celery_app.mark_celery_worker_local_shutdown()
    assert embedded_celery.is_celery_running() is False
    embedded_celery._beat_running.clear()


def test_celery_app_enables_broker_channel_error_retry() -> None:
    assert celery_app.celery_app.conf.broker_channel_error_retry is True


def test_reset_celery_worker_state_clears_loop_and_inflight_but_keeps_revoked(
    monkeypatch,
) -> None:
    import kombu.asynchronous
    from celery.worker import state as worker_state

    prev_loop = kombu.asynchronous.get_event_loop()
    dummy_loop = object()
    kombu.asynchronous.set_event_loop(dummy_loop)
    worker_state.should_stop = 0
    worker_state.should_terminate = 1
    worker_state.requests["req-1"] = object()
    worker_state.revoked.add("revoked-task-1")
    try:
        embedded_celery._reset_celery_worker_state()
        assert worker_state.should_stop is None
        assert worker_state.should_terminate is None
        assert "req-1" not in worker_state.requests
        assert "revoked-task-1" in worker_state.revoked
        assert kombu.asynchronous.get_event_loop() is None
    finally:
        worker_state.revoked.discard("revoked-task-1")
        kombu.asynchronous.set_event_loop(prev_loop)
