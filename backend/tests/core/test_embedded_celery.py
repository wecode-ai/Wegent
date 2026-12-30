# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import os
import threading
import time
from types import SimpleNamespace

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


def test_supervisor_handles_returns_and_errors_until_shutdown(monkeypatch) -> None:
    stop = threading.Event()
    ready = threading.Event()
    waits = []
    clock = iter([0, 1, 2, 3, 4, 65])
    outcomes = iter([None, SystemExit(1), RuntimeError("broker error")])

    def run() -> None:
        ready.set()
        error = next(outcomes)
        if error:
            raise error

    def wait(delay: float) -> bool:
        assert not ready.is_set()
        waits.append(delay)
        if len(waits) == 3:
            stop.set()
        return stop.is_set()

    monkeypatch.setattr(
        embedded_celery, "time", SimpleNamespace(monotonic=lambda: next(clock))
    )
    monkeypatch.setattr(stop, "wait", wait)
    embedded_celery._supervise("test", run, ready, stop)
    assert waits == [1, 2, 1]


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
