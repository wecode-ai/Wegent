# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Verify real Sandbox cleanup, workspace uploads, and durable archive recovery."""

import asyncio
import io
import json
import os
import tarfile
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
from e2e._runtime_tools import IMAGE, MANAGER, docker, json_response
from redis import Redis

from app.core.config import settings
from app.core.security import create_access_token
from app.db.session import SessionLocal
from app.models.task import TaskResource
from app.services.workspace_archive.storage import ArchiveStorageService

API = os.environ.get("E2E_API_URL", "http://localhost:8000")
PAYLOAD = b"workspace archive end-to-end marker\n"


@dataclass(frozen=True)
class Runtime:
    task_id: int
    name: str
    container_id: str
    url: str

    def archive_url(self, operation: str) -> str:
        return f"{API}/api/internal/workspace-archives/{self.task_id}/{operation}"

    @property
    def proxy_files(self) -> str:
        return f"{MANAGER}/e2b/proxy/{self.task_id}/8080/files"


async def archive_download(
    client: httpx.AsyncClient, runtime: Runtime
) -> httpx.Response:
    token = os.environ.get("E2E_INTERNAL_SERVICE_TOKEN")
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return await client.get(runtime.archive_url("download-url"), headers=headers)


async def assert_archive_requires_token(
    client: httpx.AsyncClient,
    runtime: Runtime,
    method: str,
    operation: str,
    *,
    payload: dict[str, str] | None = None,
) -> None:
    for case, headers in (
        ("missing", {}),
        ("invalid", {"Authorization": "Bearer invalid-archive-token"}),
    ):
        response = await client.request(
            method, runtime.archive_url(operation), headers=headers, json=payload
        )
        context = f"{method} {operation} with {case} token"
        assert (
            response.status_code == 401
        ), f"{context} returned {response.status_code}, expected 401"
        assert response.headers.get("WWW-Authenticate") == "Bearer", context
        body = response.json()
        assert "download_url" not in body and "storage_key" not in body, context
        assert "archive" not in body and "success" not in body, context
    print(
        f"PASS {method} {operation} rejects missing and invalid tokens with 401",
        flush=True,
    )


@contextmanager
def task_fixture() -> Iterator[tuple[int, str]]:
    name = f"archive-e2e-{uuid4().hex[:12]}"
    with SessionLocal() as db:
        task = TaskResource(
            user_id=1,
            kind="Task",
            name=name,
            namespace="default",
            is_active=TaskResource.STATE_ACTIVE,
            json={
                "apiVersion": "agent.wecode.io/v1",
                "kind": "Task",
                "metadata": {"name": name, "namespace": "default"},
                "spec": {"title": name, "prompt": name},
                "status": {"status": "COMPLETED"},
            },
        )
        db.add(task)
        db.flush()
        task_id = task.id
        db.commit()
    try:
        yield task_id, name
    finally:
        with SessionLocal() as db:
            task = db.get(TaskResource, task_id)
            if task is not None:
                db.delete(task)
                db.commit()


@asynccontextmanager
async def sandbox(client: httpx.AsyncClient) -> AsyncIterator[Runtime]:
    with task_fixture() as (task_id, name):
        try:
            created = await activate(client, task_id, name)
            assert created["status"] == "running", created
            detail = json_response(await client.get(f"{MANAGER}/sandboxes/{task_id}"))
            container_name = created["container_name"]
            container_id = docker("inspect", "--format", "{{.Id}}", container_name)
            yield Runtime(
                task_id, container_name, container_id.stdout.strip(), detail["base_url"]
            )
        finally:
            containers = docker(
                "ps",
                "-aq",
                "--filter",
                f"label=task_id={task_id}",
                "--filter",
                "label=owner=executor_manager",
            ).stdout.split()
            if containers:
                docker("rm", "-f", *containers)


async def activate(
    client: httpx.AsyncClient, task_id: int, name: str, **metadata: Any
) -> dict[str, Any]:
    return json_response(
        await client.post(
            f"{MANAGER}/sandboxes",
            json={
                "shell_type": "ClaudeCode",
                "user_id": 1,
                "user_name": name,
                "timeout": 300,
                "metadata": {"task_id": task_id, "task_type": "sandbox", **metadata},
            },
            timeout=45,
        )
    )


async def cleanup(
    client: httpx.AsyncClient, runtime: Runtime, *, archive: bool = True
) -> dict[str, Any]:
    return json_response(
        await client.post(
            f"{MANAGER}/sandboxes/cleanup-by-task",
            json={
                "task_id": runtime.task_id,
                "archive_before_delete": archive,
                "delete_on_archive_failure": False,
            },
            timeout=25,
        )
    )


async def uploaded(
    client: httpx.AsyncClient, runtime: Runtime, filename: str
) -> dict[str, Any]:
    download = json_response(await archive_download(client, runtime))
    blob = await client.get(download["download_url"])
    blob.raise_for_status()
    with tarfile.open(fileobj=io.BytesIO(blob.content), mode="r:gz") as archive:
        matches = [item for item in archive if Path(item.name).name == filename]
        assert len(matches) == 1, archive.getnames()
        content = archive.extractfile(matches[0])
        assert content is not None and content.read() == PAYLOAD
    return download


async def assert_removed(client: httpx.AsyncClient, runtime: Runtime) -> None:
    response = await client.get(f"{MANAGER}/sandboxes/{runtime.task_id}")
    assert response.status_code == 404, response.text
    assert not docker(
        "ps", "-aq", "--filter", f"id={runtime.container_id}"
    ).stdout.strip()


async def empty_cleanup(client: httpx.AsyncClient) -> None:
    async with sandbox(client) as runtime:
        docker(
            "exec",
            runtime.container_id,
            "sh",
            "-ec",
            'for root in "$@"; do test -d "$root"; test -z "$(ls -A "$root")"; done',
            "sh",
            f"/root/.wegent/workspace/{runtime.task_id}",
            "/home/user",
        )
        result = await cleanup(client, runtime)
        assert result["reason"] == "sandbox_deleted", result
        assert result["archived"] is False and result["redis_cleared"] is True, result
        await assert_removed(client, runtime)
        response = await archive_download(client, runtime)
        assert json_response(response, 404)["detail"] == "archive_not_found"
    print(
        "PASS empty archive crosses Backend and Executor without storing an archive",
        flush=True,
    )


async def observed(description: str, condition: Callable[[], bool]) -> None:
    try:
        async with asyncio.timeout(8):
            while not await asyncio.to_thread(condition):
                await asyncio.sleep(0.1)
    except TimeoutError as exc:
        raise AssertionError(f"Timed out waiting for {description}") from exc


async def upload_during_cleanup(client: httpx.AsyncClient) -> None:
    async with sandbox(client) as runtime:
        release = asyncio.Event()
        filename = f"streamed-{runtime.task_id}.txt"
        rejected_filename = f"queued-{runtime.task_id}.txt"

        async def multipart() -> AsyncIterator[bytes]:
            yield (
                b'--archive-e2e\r\nContent-Disposition: form-data; name="file"; '
                b'filename="marker.txt"\r\n\r\n' + PAYLOAD
            )
            await asyncio.wait_for(release.wait(), timeout=25)
            yield b"\r\n--archive-e2e--\r\n"

        def executor_logged(event: str, marker: str) -> bool:
            logs = docker("logs", runtime.container_id)
            return any(
                event in line and marker in line
                for line in (logs.stdout + logs.stderr).splitlines()
            )

        manager_log = Path("../executor_manager/workspace-manager.log")
        async with asyncio.TaskGroup() as tasks:
            upload = tasks.create_task(
                client.post(
                    f"{runtime.url}/files",
                    params={"path": f"/home/user/{filename}"},
                    headers={
                        "Content-Type": "multipart/form-data; boundary=archive-e2e"
                    },
                    content=multipart(),
                    timeout=25,
                )
            )
            try:
                await observed(
                    "Executor holding the upload open",
                    lambda: executor_logged("envd file upload request", filename),
                )
                deleting = tasks.create_task(cleanup(client, runtime))
                await observed(
                    "cleanup reaching the Executor archive endpoint",
                    lambda: executor_logged(
                        "archive paths resolved", "operation=archive"
                    ),
                )
                queued = tasks.create_task(
                    client.post(
                        runtime.proxy_files,
                        params={"path": f"/home/user/{rejected_filename}"},
                        files={"file": ("marker.txt", PAYLOAD)},
                        timeout=25,
                    )
                )
                await observed(
                    "Manager accepting the second upload while cleanup holds the lease",
                    lambda: any(
                        "Proxying POST files" in line and rejected_filename in line
                        for line in manager_log.read_text().splitlines()
                    ),
                )
                assert not deleting.done() and not queued.done()
            finally:
                release.set()
        upload.result().raise_for_status()
        assert deleting.result()["reason"] == "sandbox_deleted", deleting.result()
        assert deleting.result()["archived"] is True, deleting.result()
        assert queued.result().status_code == 503, queued.result().text
        await assert_archive_requires_token(client, runtime, "GET", "download-url")
        await uploaded(client, runtime, filename)
        await assert_removed(client, runtime)
    print(
        "PASS cleanup waits for publication and fences the overlapping proxy write",
        flush=True,
    )


async def interrupted_deletion(client: httpx.AsyncClient, redis: Redis) -> None:
    async with sandbox(client) as runtime:
        filename = "before-interruption.txt"
        response = await client.post(
            runtime.proxy_files,
            params={"path": f"/home/user/{filename}"},
            files={"file": (filename, PAYLOAD)},
        )
        response.raise_for_status()
        user = os.environ["E2E_ARCHIVE_REDIS_USER"]
        redis.execute_command("ACL", "SETUSER", user, "-watch")
        try:
            interrupted = await cleanup(client, runtime)
        finally:
            redis.execute_command("ACL", "SETUSER", user, "+watch")
        assert interrupted["reason"] == "sandbox_storage_unavailable", interrupted
        assert interrupted["archived"] and interrupted["deleted"], interrupted
        assert interrupted["redis_cleared"] is False, interrupted
        assert not docker(
            "ps", "-aq", "--filter", f"id={runtime.container_id}"
        ).stdout.strip()
        stored = redis.hget(f"wegent-sandbox-session:{runtime.task_id}", "__sandbox__")
        assert stored is not None
        session = json.loads(stored)
        assert (
            session["status"] == "terminating" and session["cleanup_container_removed"]
        )
        archive = await uploaded(client, runtime, filename)

        # A replacement can claim the old name before the cleanup retry.
        replacement = docker(
            "create",
            "--name",
            runtime.name,
            "--label",
            f"task_id={runtime.task_id}",
            "--label",
            "owner=executor_manager",
            IMAGE,
        ).stdout.strip()
        recovered = await cleanup(client, runtime)
        assert recovered["reason"] == "sandbox_metadata_cleared", recovered
        assert (
            recovered["redis_cleared"] and recovered["delete_attempts"] == []
        ), recovered
        await assert_removed(client, runtime)
        assert (
            docker("inspect", "--format", "{{.Id}}", runtime.name).stdout.strip()
            == replacement
        )
        assert (await uploaded(client, runtime, filename))["storage_key"] == archive[
            "storage_key"
        ]
    print(
        "PASS interrupted cleanup resumes without touching the replacement", flush=True
    )


async def cleanup_failed_restore(
    client: httpx.AsyncClient, redis: Redis, runtime: Runtime, failed_name: str
) -> None:
    key = f"wegent-sandbox-session:{runtime.task_id}"
    user = os.environ["E2E_ARCHIVE_REDIS_USER"]
    redis.execute_command("ACL", "SETUSER", user, "-watch")
    try:
        interrupted = await cleanup(client, runtime, archive=False)
    finally:
        redis.execute_command("ACL", "SETUSER", user, "+watch")
    assert interrupted["deleted"] and not interrupted["redis_cleared"], interrupted
    stored = json.loads(redis.hget(key, "__sandbox__"))
    assert stored["status"] == "terminating" and stored["cleanup_container_removed"]
    assert stored["metadata"]["workspace_restore_pending"] is True
    assert not docker("ps", "-aq", "--filter", f"name=^/{failed_name}$").stdout.strip()
    for suffix in ("", "/executions"):
        json_response(
            await client.get(f"{MANAGER}/sandboxes/{runtime.task_id}{suffix}"), 404
        )

    cleared = await cleanup(client, runtime, archive=False)
    assert cleared["redis_cleared"], cleared
    stored = json.loads(redis.hget(key, "__sandbox__"))
    assert (
        stored["status"] == "terminated"
        and stored["metadata"]["workspace_restore_pending"]
    )
    assert redis.ttl(key) >= settings.WORKSPACE_ARCHIVE_RETENTION_DAYS * 86400 - 60


async def retry_after_skill_and_restore_failure(
    client: httpx.AsyncClient, redis: Redis
) -> None:
    async with sandbox(client) as runtime:
        filename = "before-skill-failure.txt"
        upload = await client.post(
            runtime.proxy_files,
            params={"path": f"/home/user/{filename}"},
            files={"file": (filename, PAYLOAD)},
        )
        upload.raise_for_status()
        await assert_archive_requires_token(client, runtime, "POST", "archive")
        await assert_archive_requires_token(
            client,
            runtime,
            "POST",
            "archive-sandbox",
            payload={"executor_name": runtime.name},
        )
        assert (await cleanup(client, runtime))["archived"]
        archive = await uploaded(client, runtime, filename)
        original = (
            (await client.get(archive["download_url"])).raise_for_status().content
        )
        storage = ArchiveStorageService().client
        bucket, object_name = settings.WORKSPACE_ARCHIVE_BUCKET, archive["storage_key"]
        corrupt = b"not a gzip archive"
        storage.put_object(bucket, object_name, io.BytesIO(corrupt), len(corrupt))
        try:
            skill = f"missing-archive-skill-{runtime.task_id}"
            failed = await activate(
                client,
                runtime.task_id,
                runtime.name,
                auth_token=create_access_token({"sub": "admin", "user_id": 1}),
                required_skills=[skill],
                bot_config=[
                    {
                        "skills": [skill],
                        "skill_refs": {
                            skill: {"skill_id": 2**63 - 1, "namespace": "default"}
                        },
                    }
                ],
            )
            assert (
                failed["status"] == "failed" and "Skill deployment" in failed["message"]
            ), failed
            await cleanup_failed_restore(
                client, redis, runtime, failed["container_name"]
            )
        finally:
            storage.put_object(bucket, object_name, io.BytesIO(original), len(original))

        recovered = await activate(client, runtime.task_id, runtime.name)
        assert recovered["status"] == "running", recovered
        assert recovered["container_name"] != failed["container_name"], recovered
        await assert_archive_requires_token(
            client,
            runtime,
            "POST",
            "restore-sandbox",
            payload={"executor_name": recovered["container_name"]},
        )
        assert (
            docker(
                "exec", recovered["container_name"], "cat", f"/home/user/{filename}"
            ).stdout.encode()
            == PAYLOAD
        )
        stored = json.loads(
            redis.hget(f"wegent-sandbox-session:{runtime.task_id}", "__sandbox__")
        )
        assert "workspace_restore_pending" not in stored["metadata"]
        await verify_completion_handoff(
            client, redis, runtime.task_id, recovered["container_name"]
        )
    print(
        "PASS failed Skill deployment and restore survive interrupted cleanup and restore on retry",
        flush=True,
    )


async def verify_completion_handoff(
    client: httpx.AsyncClient, redis: Redis, task_id: int, container: str
) -> None:
    url = f"{MANAGER}/sandboxes/{task_id}"
    key = f"wegent-sandbox:lock:task-lifecycle:{task_id}"
    owner = uuid4().hex
    assert redis.set(key, owner, nx=True, ex=30)
    state = json_response(await client.get(f"{url}/cleanup-state"))
    assert state["present"] is True
    endpoint = f"{url}/terminate-with-lease"
    rejected = await client.post(endpoint, json={"owner_token": "stale"}, timeout=3)
    assert rejected.status_code == 503 and redis.get(key) == owner.encode()
    result = json_response(
        await client.post(endpoint, json={"owner_token": owner}, timeout=10)
    )
    assert result["status"] == "terminated" and not redis.exists(key)
    assert not docker("ps", "-aq", "--filter", f"name=^/{container}$").stdout.strip()
    replay = await client.post(endpoint, json={"owner_token": owner}, timeout=3)
    assert replay.status_code == 503 and not redis.exists(key)


async def main() -> None:
    with Redis.from_url(os.environ["REDIS_URL"], socket_timeout=3) as redis:
        async with httpx.AsyncClient(timeout=8) as client:
            await empty_cleanup(client)
            await upload_during_cleanup(client)
            await interrupted_deletion(client, redis)
            await retry_after_skill_and_restore_failure(client, redis)


if __name__ == "__main__":
    asyncio.run(main())
