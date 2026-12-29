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
from typing import Any, Optional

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
_last_worker_error: Optional[str] = None
_last_beat_error: Optional[str] = None
_lifecycle_lock = threading.Lock()

_RESTART_INITIAL_DELAY_SECONDS = 1.0
_RESTART_MAX_DELAY_SECONDS = 30.0
_RESTART_STABLE_RUN_SECONDS = 60.0


class _InterruptibleBeatService(BeatService):
    """Celery Beat service whose sleep wakes immediately on embedded shutdown."""

    def __init__(self, *args, stop_event: Optional[threading.Event] = None, **kwargs):
        self._stop_event = stop_event
        super().__init__(*args, **kwargs)

    def start(self, embedded_process: bool = False) -> None:
        from celery import signals

        stop_event = getattr(self, "_stop_event", None) or _shutdown_event
        logger.info("[EmbeddedCelery] Beat service loop starting")
        signals.beat_init.send(sender=self)
        try:
            while not self._is_shutdown.is_set() and not stop_event.is_set():
                interval = self.scheduler.tick()
                if interval and interval > 0.0:
                    if stop_event.wait(timeout=interval):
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

    def __init__(self, *args, stop_event: Optional[threading.Event] = None, **kwargs):
        self._stop_event = stop_event
        super().__init__(*args, **kwargs)

    def start_scheduler(self) -> None:
        global _beat_service, _last_beat_error
        stop_event = self._stop_event or _shutdown_event
        service_kwargs = {
            "app": self.app,
            "max_interval": self.max_interval,
            "scheduler_cls": self.scheduler_cls,
            "schedule_filename": self.schedule,
        }
        if isinstance(self.Service, type) and issubclass(
            self.Service, _InterruptibleBeatService
        ):
            service_kwargs["stop_event"] = stop_event
        service = self.Service(**service_kwargs)
        _beat_service = service
        if stop_event.is_set():
            service.stop(wait=False)
            return
        _last_beat_error = None
        _beat_running.set()
        try:
            if not self.quiet:
                print(self.banner(service))
            self.setup_logging()
            service.start()
        finally:
            _beat_running.clear()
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
    global _last_worker_error
    _last_worker_error = None
    _worker_ready.set()


def mark_embedded_worker_not_ready() -> None:
    """Record that the embedded worker consumer is no longer ready."""
    _worker_ready.clear()


def _reset_celery_worker_state() -> None:
    """Clear module-level Celery and Kombu state before restarting an embedded worker."""
    try:
        worker_state.should_stop = None
        worker_state.should_terminate = None
        # Clear in-flight tracking without touching revoked task IDs.
        worker_state.requests.clear()
        worker_state.reserved_requests.clear()
        worker_state.active_requests.clear()
    except Exception:
        logger.debug(
            "[EmbeddedCelery] Unable to reset Celery worker state", exc_info=True
        )
    try:
        from kombu.asynchronous import set_event_loop

        set_event_loop(None)
    except Exception:
        logger.debug("[EmbeddedCelery] Unable to reset Kombu event loop", exc_info=True)


def _next_restart_delay(current_delay: float, run_duration: float) -> float:
    """Compute backoff delay before the next restart attempt."""
    if run_duration >= _RESTART_STABLE_RUN_SECONDS:
        return _RESTART_INITIAL_DELAY_SECONDS
    return min(current_delay * 2.0, _RESTART_MAX_DELAY_SECONDS)


def _run_worker(app: Celery, stop_event: Optional[threading.Event] = None) -> None:
    """Run Celery worker in a thread, restarting with backoff on unexpected exit."""
    global _last_worker_error
    event = stop_event or _shutdown_event
    restart_delay = _RESTART_INITIAL_DELAY_SECONDS
    attempt = 0
    while not event.is_set():
        attempt += 1
        started_at = time.monotonic()
        _worker_ready.clear()
        _reset_celery_worker_state()
        if event.is_set():
            break
        exit_reason = "returned unexpectedly"
        try:
            logger.info(
                "[EmbeddedCelery] Starting worker thread (attempt %d)...",
                attempt,
            )
            # Use solo pool for thread-based execution
            # concurrency=1 to avoid issues in embedded mode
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
        except SystemExit as e:
            exit_reason = f"raised SystemExit({e.code!r})"
            if not event.is_set():
                logger.error(f"[EmbeddedCelery] Worker {exit_reason}")
        except Exception as e:
            exit_reason = f"raised {type(e).__name__}: {e}"
            if not event.is_set():
                logger.error(f"[EmbeddedCelery] Worker error: {e}", exc_info=True)
        finally:
            _worker_ready.clear()

        if event.is_set():
            break

        _last_worker_error = exit_reason
        run_duration = time.monotonic() - started_at
        delay = (
            _RESTART_INITIAL_DELAY_SECONDS
            if run_duration >= _RESTART_STABLE_RUN_SECONDS
            else restart_delay
        )
        logger.warning(
            "[EmbeddedCelery] Worker %s after %.1fs; restarting in %.1fs...",
            exit_reason,
            run_duration,
            delay,
        )
        if event.wait(delay):
            break
        restart_delay = _next_restart_delay(delay, run_duration)


def _run_beat(app: Celery, stop_event: Optional[threading.Event] = None) -> None:
    """Run Celery beat scheduler in a thread, restarting with backoff on unexpected exit."""
    global _beat_service, _last_beat_error
    event = stop_event or _shutdown_event
    restart_delay = _RESTART_INITIAL_DELAY_SECONDS
    attempt = 0
    while not event.is_set():
        attempt += 1
        started_at = time.monotonic()
        _beat_running.clear()
        exit_reason = "returned unexpectedly"
        try:
            logger.info(
                "[EmbeddedCelery] Starting beat thread (attempt %d)...",
                attempt,
            )
            beat = _EmbeddedBeat(app=app, loglevel="INFO", stop_event=event)
            beat.run()
        except SystemExit as e:
            exit_reason = f"raised SystemExit({e.code!r})"
            if not event.is_set():
                logger.error(f"[EmbeddedCelery] Beat {exit_reason}")
        except Exception as e:
            exit_reason = f"raised {type(e).__name__}: {e}"
            if not event.is_set():
                logger.error(f"[EmbeddedCelery] Beat error: {e}", exc_info=True)
        finally:
            _beat_running.clear()
            _beat_service = None

        if event.is_set():
            break

        _last_beat_error = exit_reason
        run_duration = time.monotonic() - started_at
        delay = (
            _RESTART_INITIAL_DELAY_SECONDS
            if run_duration >= _RESTART_STABLE_RUN_SECONDS
            else restart_delay
        )
        logger.warning(
            "[EmbeddedCelery] Beat %s after %.1fs; restarting in %.1fs...",
            exit_reason,
            run_duration,
            delay,
        )
        if event.wait(delay):
            break
        restart_delay = _next_restart_delay(delay, run_duration)


def start_embedded_celery() -> None:
    """Start embedded Celery worker and beat as daemon threads."""
    global _worker_thread, _beat_thread, _shutdown_event, _embedded_mode_active
    global _last_worker_error, _last_beat_error

    from app.core.celery_app import celery_app

    with _lifecycle_lock:
        if (_worker_thread is not None and _worker_thread.is_alive()) or (
            _beat_thread is not None and _beat_thread.is_alive()
        ):
            logger.warning(
                "[EmbeddedCelery] Previous embedded Celery threads are still alive; "
                "skipping duplicate start"
            )
            return

        stop_event = threading.Event()
        _shutdown_event = stop_event
        _embedded_mode_active = True
        _worker_ready.clear()
        _beat_running.clear()
        _last_worker_error = None
        _last_beat_error = None
        worker_state.should_stop = None
        worker_state.should_terminate = None
        _prepare_embedded_worker_environment()

        # Start worker thread
        _worker_thread = threading.Thread(
            target=_run_worker,
            args=(celery_app, stop_event),
            daemon=True,
            name="celery-worker",
        )
        _worker_thread.start()
        logger.info("[EmbeddedCelery] Worker thread started")

        # Start beat thread
        _beat_thread = threading.Thread(
            target=_run_beat,
            args=(celery_app, stop_event),
            daemon=True,
            name="celery-beat",
        )
        _beat_thread.start()
        logger.info("[EmbeddedCelery] Beat thread started")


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
        and _worker_ready.is_set()
        and _beat_running.is_set()
        and _last_worker_error is None
        and _last_beat_error is None
    )
