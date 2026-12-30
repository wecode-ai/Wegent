# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Embedded Celery Worker and Beat for running within the Backend process.

This module allows running Celery Worker and Beat as background threads
within the FastAPI application, eliminating the need for separate processes.

Usage:
    In FastAPI lifespan:
        from app.core.embedded_celery import start_embedded_celery, stop_embedded_celery

        @asynccontextmanager
        async def lifespan(app: FastAPI):
            start_embedded_celery()
            yield
            stop_embedded_celery()
"""

import logging
import os
import sys
import threading
import time
from typing import Any, Callable, Optional

from celery import Celery
from celery.apps.beat import Beat
from celery.beat import Service as BeatService
from celery.platforms import EX_OK
from celery.worker import state as worker_state

logger = logging.getLogger(__name__)

# Global references to threads and beat service
_worker_thread: Optional[threading.Thread] = None
_beat_thread: Optional[threading.Thread] = None
_beat_service: Optional[Any] = None
_shutdown_event = threading.Event()
_embedded_mode_active = False
_worker_ready = threading.Event()
_beat_running = threading.Event()
_lifecycle_lock = threading.Lock()
_loader_lock = threading.Lock()

_RESTART_INITIAL_DELAY_SECONDS = 1.0
_RESTART_MAX_DELAY_SECONDS = 30.0
_RESTART_STABLE_RUN_SECONDS = 60.0


class _InterruptibleBeatService(BeatService):
    """Celery Beat service whose sleep wakes immediately on embedded shutdown."""

    def start(self, embedded_process: bool = False) -> None:
        from celery import signals

        logger.info("[EmbeddedCelery] Beat service loop starting")
        signals.beat_init.send(sender=self)
        try:
            while not self._is_shutdown.is_set() and not _shutdown_event.is_set():
                interval = self.scheduler.tick()
                _beat_running.set()
                if interval and interval > 0.0:
                    if _shutdown_event.wait(timeout=interval):
                        break
                    if self.scheduler.should_sync():
                        self.scheduler._do_sync()
        except (KeyboardInterrupt, SystemExit):
            self._is_shutdown.set()
        finally:
            self._is_stopped.set()
            self.sync()


class _EmbeddedBeat(Beat):
    """Beat wrapper that captures the active service instance for shutdown."""

    Service = _InterruptibleBeatService

    def start_scheduler(self) -> None:
        global _beat_service
        service = self.Service(
            app=self.app,
            max_interval=self.max_interval,
            scheduler_cls=self.scheduler_cls,
            schedule_filename=self.schedule,
        )
        _beat_service = service
        try:
            if not self.quiet:
                print(self.banner(service))
            self.setup_logging()
            service.start()
        finally:
            if _beat_service is service:
                _beat_service = None


def _prepare_embedded_worker_environment() -> None:
    """Prevent Celery's macOS workaround from hiding system proxy settings."""
    if sys.platform == "darwin":
        # Celery normally sets this non-empty dummy variable for standalone
        # workers. In embedded mode that mutates the Backend process environment,
        # causing urllib/httpx to skip the actual macOS system proxy settings.
        os.environ["celery_dummy_proxy"] = ""


def is_embedded_shutdown_requested() -> bool:
    """Return True when embedded Celery has been explicitly asked to stop."""
    return _shutdown_event.is_set()


def is_embedded_celery_active() -> bool:
    """Return True while embedded Celery threads are managed in this process."""
    return _embedded_mode_active


def mark_embedded_worker_ready() -> None:
    """Record that the embedded worker consumer is ready to process tasks."""
    _worker_ready.set()


def mark_embedded_worker_not_ready() -> None:
    """Record that the embedded worker consumer is no longer ready."""
    _worker_ready.clear()


def _reset_celery_worker_state() -> None:
    """Discard the previous consumer's state but retain revoked task IDs."""
    from kombu.asynchronous import set_event_loop

    worker_state.should_stop = None
    worker_state.should_terminate = None
    worker_state.requests.clear()
    worker_state.reserved_requests.clear()
    worker_state.active_requests.clear()
    set_event_loop(None)


def _supervise(
    name: str, run: Callable[[], None], ready: threading.Event, stop: threading.Event
) -> None:
    """Restart one service until shutdown, including after a normal CLI return."""
    delay = _RESTART_INITIAL_DELAY_SECONDS
    while not stop.is_set():
        started = time.monotonic()
        try:
            run()
        except (SystemExit, Exception):
            if not stop.is_set():
                logger.exception("[EmbeddedCelery] %s failed", name)
        finally:
            ready.clear()

        if stop.is_set():
            return
        if time.monotonic() - started >= _RESTART_STABLE_RUN_SECONDS:
            delay = _RESTART_INITIAL_DELAY_SECONDS
        logger.warning("[EmbeddedCelery] %s exited, restarting in %.1fs", name, delay)
        if stop.wait(delay):
            return
        delay = min(delay * 2, _RESTART_MAX_DELAY_SECONDS)


def _initialize_loader(app: Celery) -> None:
    # Celery marks the loader initialized before it finishes importing tasks.
    # Keep that work on the daemon threads, but never consume a partial registry.
    with _loader_lock:
        try:
            app.loader.init_worker()
        except Exception:
            app.loader.worker_initialized = False
            raise


def _run_worker(app: Celery) -> None:
    _initialize_loader(app)
    _reset_celery_worker_state()
    if not _shutdown_event.is_set():
        app.worker_main(
            argv=[
                "worker",
                "--loglevel=info",
                "--pool=solo",
                "--concurrency=1",
                "--without-heartbeat",
                "--without-gossip",
                "--without-mingle",
            ]
        )


def _run_beat(app: Celery) -> None:
    _initialize_loader(app)
    if not _shutdown_event.is_set():
        _EmbeddedBeat(app=app, loglevel="INFO").run()


def _start_thread(
    name: str, run: Callable[[], None], ready: threading.Event
) -> threading.Thread:
    thread = threading.Thread(
        target=_supervise,
        args=(name, run, ready, _shutdown_event),
        daemon=True,
        name=name,
    )
    thread.start()
    return thread


def start_embedded_celery() -> None:
    """Only reuse a fully running pair. A draining pair must finish first."""
    global _worker_thread, _beat_thread, _embedded_mode_active
    from app.core.celery_app import celery_app

    with _lifecycle_lock:
        worker_alive = _worker_thread is not None and _worker_thread.is_alive()
        beat_alive = _beat_thread is not None and _beat_thread.is_alive()
        if worker_alive and beat_alive and not _shutdown_event.is_set():
            return
        if worker_alive or beat_alive:
            raise RuntimeError("Previous embedded Celery threads have not stopped")

        _shutdown_event.clear()
        _worker_ready.clear()
        _beat_running.clear()
        _prepare_embedded_worker_environment()
        # One retry owner: replace the whole consumer and its Hub on broker loss.
        celery_app.conf.update(
            broker_connection_retry=False, broker_connection_retry_on_startup=False
        )
        _embedded_mode_active = True
        try:
            _worker_thread = _start_thread(
                "celery-worker", lambda: _run_worker(celery_app), _worker_ready
            )
            _beat_thread = _start_thread(
                "celery-beat", lambda: _run_beat(celery_app), _beat_running
            )
        except Exception:
            _shutdown_event.set()
            worker_state.should_stop = EX_OK
            _embedded_mode_active = bool(_worker_thread and _worker_thread.is_alive())
            raise


def stop_embedded_celery(timeout: float = 10.0) -> None:
    """
    Gracefully stop embedded Celery worker and beat.

    This ensures that:
    1. Beat scheduler releases its Redis lock properly
    2. Worker completes current tasks before shutdown

    Args:
        timeout: Maximum seconds to wait for graceful shutdown
    """
    global _worker_thread, _beat_thread, _beat_service, _embedded_mode_active

    with _lifecycle_lock:
        logger.info("[EmbeddedCelery] Stopping embedded Celery...")
        _shutdown_event.set()
        _worker_ready.clear()
        _beat_running.clear()
        # Signal the in-process Celery worker loop to exit cleanly (non-main threads
        # cannot rely on Celery's SIGTERM handler).
        worker_state.should_stop = EX_OK

        # Step 1: Gracefully stop Beat service and release its Redis lock.
        service = _beat_service
        if service is not None:
            try:
                logger.info("[EmbeddedCelery] Stopping beat scheduler gracefully...")
                service.stop(wait=False)
                scheduler = getattr(service, "scheduler", None)
                if scheduler and hasattr(scheduler, "lock"):
                    try:
                        scheduler.lock.release()
                        logger.info("[EmbeddedCelery] Released RedBeat lock")
                    except Exception as e:
                        logger.warning(f"[EmbeddedCelery] Failed to release lock: {e}")
            except Exception as e:
                logger.warning(f"[EmbeddedCelery] Error during beat shutdown: {e}")

        # Step 2: Wait for threads to finish (with timeout)
        if _beat_thread and _beat_thread.is_alive():
            logger.info("[EmbeddedCelery] Waiting for beat thread to stop...")
            _beat_thread.join(timeout=timeout / 2)
            if _beat_thread.is_alive():
                logger.warning("[EmbeddedCelery] Beat thread did not stop gracefully")

        if _worker_thread and _worker_thread.is_alive():
            logger.info("[EmbeddedCelery] Waiting for worker thread to stop...")
            _worker_thread.join(timeout=timeout / 2)
            if _worker_thread.is_alive():
                logger.warning("[EmbeddedCelery] Worker thread did not stop gracefully")

        still_alive = (_worker_thread is not None and _worker_thread.is_alive()) or (
            _beat_thread is not None and _beat_thread.is_alive()
        )
        if not (_worker_thread and _worker_thread.is_alive()):
            _worker_thread = None
        if not (_beat_thread and _beat_thread.is_alive()):
            _beat_thread = None
            _beat_service = None
        if not still_alive:
            _embedded_mode_active = False
            logger.info("[EmbeddedCelery] Embedded Celery stopped")


def is_celery_running() -> bool:
    """Check if embedded Celery worker and beat are alive and not in a crash loop."""
    return (
        _worker_thread is not None
        and _worker_thread.is_alive()
        and _beat_thread is not None
        and _beat_thread.is_alive()
        and not _shutdown_event.is_set()
        and _worker_ready.is_set()
        and _beat_running.is_set()
    )
