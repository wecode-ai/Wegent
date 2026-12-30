# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import os
import threading
import time
from types import SimpleNamespace

from celery.platforms import EX_OK

from app.core import embedded_celery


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
