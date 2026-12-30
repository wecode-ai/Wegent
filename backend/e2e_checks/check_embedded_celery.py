"""Exercise the embedded scheduler against a dedicated local Redis database."""

import faulthandler
import os
import threading
import time
from tempfile import TemporaryDirectory
from typing import Callable
from uuid import uuid4

from redis import Redis

from app.core import embedded_celery, local_shutdown
from app.core.celery_app import celery_app
from app.core.config import settings
from app.core.scheduler.celery_backend import CeleryBeatBackend

entered = threading.Event()
release = threading.Event()


@celery_app.task
def probe(value: str, block: bool = False) -> str:
    if block:
        entered.set()
        assert release.wait(10), "Timed out waiting for shutdown check"
    return value


def wait_for(condition: Callable[[], bool], step: str, timeout: float = 8) -> None:
    deadline = time.monotonic() + timeout
    poll = threading.Event()
    while not condition():
        if time.monotonic() >= deadline:
            faulthandler.dump_traceback()
            raise AssertionError(f"Timed out waiting for {step}")
        poll.wait(0.02)


def interrupt_consumer(redis: Redis, name: str) -> bool:
    for client in redis.client_list():
        if (
            client["name"] == name
            and client["cmd"] == "brpop"
            and "b" in client["flags"]
        ):
            # A real ResponseError on the blocked consumer, like a Redis BUSY reply.
            return bool(redis.client_unblock(int(client["id"]), error=True))
    return False


def check() -> None:
    url = os.environ["REDIS_URL"]
    assert settings.EMBEDDED_CELERY_ENABLED and not settings.SCHEDULED_TASKS_ENABLED
    assert celery_app.conf.broker_url == celery_app.conf.result_backend == url
    scheduler = CeleryBeatBackend()
    with TemporaryDirectory() as directory, Redis.from_url(url) as redis:
        name = f"probe-{uuid4()}"
        celery_app.conf.update(
            broker_transport_options={
                **celery_app.conf.broker_transport_options,
                "client_name": name,
            },
            beat_schedule_filename=f"{directory}/schedule",
            task_default_queue=name,
        )
        scheduler.start()
        try:
            wait_for(embedded_celery.is_celery_running, "initial readiness", timeout=25)
            assert (
                probe.delay("before").get(timeout=5, disable_sync_subtasks=False)
                == "before"
            )
            for attempt in range(2):
                wait_for(
                    lambda: interrupt_consumer(redis, name), "blocked Redis consumer"
                )
                wait_for(
                    lambda: not scheduler.health_check()["healthy"],
                    "unhealthy during backoff",
                )
                wait_for(embedded_celery.is_celery_running, "consumer recovery")
                assert not local_shutdown.is_local_shutdown()
                value = f"after-{attempt}"
                assert (
                    probe.delay(value).get(timeout=5, disable_sync_subtasks=False)
                    == value
                )

            result = probe.delay("drained", True)
            assert entered.wait(5), "Worker did not enter the long task"
            embedded_celery.stop_embedded_celery(timeout=0.1)
            try:
                CeleryBeatBackend().start()
            except RuntimeError as error:
                assert "have not stopped" in str(error)
            else:
                raise AssertionError("Reported startup while previous worker drained")
            release.set()
            assert result.get(timeout=5, disable_sync_subtasks=False) == "drained"
            scheduler.stop()
            assert not embedded_celery.is_celery_running()
            scheduler.start()
            wait_for(embedded_celery.is_celery_running, "restart after drain")
            assert (
                probe.delay("restarted").get(timeout=5, disable_sync_subtasks=False)
                == "restarted"
            )
        finally:
            release.set()
            scheduler.stop()


if __name__ == "__main__":
    check()
