# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Hold real plugin coordination faults in the isolated desktop harness."""

from __future__ import annotations

import json
import os
import sys
import threading
from collections.abc import Callable
from pathlib import Path
from queue import SimpleQueue
from urllib.parse import urlparse

import pymysql
from redis import Redis

_output_lock = threading.Lock()


def emit(event: str, **details: str | int) -> None:
    with _output_lock:
        print(json.dumps({"event": event, **details}), flush=True)


def main() -> None:
    mode = os.environ.get("WEWORK_E2E_PLUGIN_FAULT", "lease")
    if mode == "scan-lock":
        hold_scan_lock()
        return
    url = os.environ["WEWORK_E2E_PLUGIN_REDIS_URL"]
    parsed = urlparse(url)
    if parsed.hostname != "127.0.0.1" or parsed.port != int(
        os.environ["WEWORK_E2E_PLUGIN_REDIS_PORT"]
    ):
        raise ValueError("The lease fixture requires the isolated loopback Redis")
    user_id = int(os.environ["WEWORK_E2E_PLUGIN_USER_ID"])
    if user_id <= 0:
        raise ValueError("The lease fixture requires a positive user ID")
    name = os.environ.get("WEWORK_E2E_PLUGIN_NAME", "")
    client = Redis.from_url(url, socket_connect_timeout=1, socket_timeout=2)
    if mode in {"user-row", "device-row", "plugin-row"}:
        options = json.loads(os.environ["WEWORK_E2E_PLUGIN_MYSQL"])
        if options["host"] != "127.0.0.1" or not options["database"].startswith(
            "wework_e2e_"
        ):
            raise ValueError("The row lock requires the isolated E2E MySQL")
        with pymysql.connect(**options, user="root", autocommit=False) as db:
            released = threading.Event()
            try:
                with db.cursor() as cursor:
                    if mode == "plugin-row":
                        record_id = int(os.environ["WEWORK_E2E_DEVICE_RECORD_ID"])
                        if record_id <= 0:
                            raise ValueError(
                                "The fixture requires a positive record ID"
                            )
                        # Avoid secondary-index next-key locks on other plugins.
                        cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                        cursor.execute(
                            "UPDATE kinds FORCE INDEX (PRIMARY) SET json=json WHERE id=%s AND user_id=%s "
                            "AND namespace='default' AND kind='InstalledPlugin'",
                            (record_id, user_id),
                        )
                        cursor.execute(
                            "SELECT id FROM kinds WHERE id=%s AND user_id=%s "
                            "AND namespace='default' AND kind='InstalledPlugin'",
                            (record_id, user_id),
                        )
                    elif mode == "device-row":
                        record_id = int(os.environ["WEWORK_E2E_DEVICE_RECORD_ID"])
                        if record_id <= 0:
                            raise ValueError(
                                "The fixture requires a positive record ID"
                            )
                        cursor.execute(
                            "SELECT id FROM kinds WHERE id=%s AND user_id=%s "
                            "AND namespace='default' AND kind='Device' FOR UPDATE",
                            (record_id, user_id),
                        )
                    else:
                        cursor.execute(
                            "SELECT id FROM users WHERE id = %s FOR UPDATE", (user_id,)
                        )
                    row = cursor.fetchone()
                    if row is None:
                        raise ValueError("The fixture row does not exist")
                if mode == "plugin-row":

                    def observe_database_wait():
                        with pymysql.connect(
                            **options, user="root", autocommit=True
                        ) as observer:
                            with observer.cursor() as cursor:
                                while not released.is_set():
                                    cursor.execute(
                                        "SELECT waits.REQUESTING_ENGINE_TRANSACTION_ID, waits.BLOCKING_ENGINE_TRANSACTION_ID "
                                        "FROM performance_schema.data_lock_waits AS waits "
                                        "JOIN performance_schema.threads AS threads "
                                        "ON waits.BLOCKING_THREAD_ID=threads.THREAD_ID "
                                        "WHERE threads.PROCESSLIST_ID=%s",
                                        (db.thread_id(),),
                                    )
                                    wait = cursor.fetchone()
                                    if wait:
                                        emit(
                                            "blocked",
                                            requestingTransactionId=str(wait[0]),
                                            blockingTransactionId=str(wait[1]),
                                        )
                                        return
                                    released.wait(0.01)

                    threading.Thread(target=observe_database_wait, daemon=True).start()
                emit("ready", connectionId=db.thread_id())
                if sys.stdin.read():
                    raise ValueError("The row lock accepts only stdin closure")
            finally:
                released.set()
                db.rollback()
                client.close()
                emit("released")
        return
    if mode == "redis-unavailable":
        # Deny real SET commands without disrupting reads needed by routing.
        # This Redis is private to this checkpoint, with the default open ACL.
        try:
            client.execute_command("ACL", "SETUSER", "default", "-set")
            emit("ready")
            if sys.stdin.read():
                raise ValueError("The Redis fault accepts only stdin closure")
        finally:
            client.execute_command("ACL", "SETUSER", "default", "+set")
            client.close()
            emit("released")
        return
    if mode == "observe-device-lock":
        key = f"device:identity-lock:{user_id}"
    elif mode in {"lease", "observe-lease"}:
        if not name or name == "undefined":
            raise ValueError("The fixture requires a plugin scope")
        key = f"wegent:plugin-write:{user_id}:{name}"
    else:
        raise ValueError("Unknown coordination fault")
    lock = None
    if mode == "lease":
        lock = client.lock(key, timeout=30, blocking_timeout=10, thread_local=False)
        if not lock.acquire():
            raise RuntimeError("The fixture could not acquire the plugin write lease")
    stopped = threading.Event()
    release_requested = threading.Event()
    failures: SimpleQueue[Exception] = SimpleQueue()

    def observe() -> None:
        # The holder's own SET has finished before subscribing. Never expose
        # raw MONITOR commands: they can contain credentials and owner tokens.
        with Redis.from_url(url).monitor() as monitor:
            emit("ready")
            for command in monitor.listen():
                if stopped.is_set():
                    return
                if command["command"].startswith(f"SET {key} "):
                    if mode == "observe-device-lock":
                        emit("device-lock-attempt")
                        return
                    emit("contended" if lock is not None else "lease-set")
                elif lock is None and command["command"] == f"ECHO {key}:pause-barrier":
                    emit("pause-barrier")

    def renew() -> None:
        assert lock is not None
        while not stopped.wait(5):
            if not lock.reacquire():
                raise RuntimeError("The fixture lost the plugin write lease")

    def wait_for_release() -> None:
        for _ in sys.stdin:
            raise ValueError("The lease fixture accepts only stdin closure")
        release_requested.set()

    def guarded(operation: Callable[[], None]) -> None:
        try:
            operation()
        except Exception as exc:
            failures.put(exc)
            release_requested.set()

    operations = [observe, wait_for_release]
    if lock is not None:
        operations.append(renew)
    for operation in operations:
        threading.Thread(target=guarded, args=(operation,), daemon=True).start()
    try:
        # Closing stdin always relinquishes the lease, including failed tests.
        release_requested.wait()
        if not failures.empty():
            raise failures.get()
    finally:
        stopped.set()
        if lock is not None:
            lock.release()
        client.close()
        emit("released")


def hold_scan_lock() -> None:
    import fcntl

    home = Path(os.environ["WEWORK_E2E_EXECUTOR_HOME"]).resolve()
    path = Path(os.environ["WEWORK_E2E_PLUGIN_SCAN_LOCK"]).resolve()
    if (
        home.name != "executor-home"
        or not path.is_relative_to(home)
        or path.parent.name != "plugin-local-sync"
        or not path.name.endswith(".scan.lock")
    ):
        raise ValueError("The scan lock requires the isolated E2E executor home")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            emit("ready")
            if sys.stdin.read():
                raise ValueError("The scan lock accepts only stdin closure")
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
            emit("released")


if __name__ == "__main__":
    main()
