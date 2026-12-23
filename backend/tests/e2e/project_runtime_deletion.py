# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise project deletion through the Platform E2E hybrid gateway."""

import argparse
import asyncio
import json
import os
import re
import signal
from contextlib import AsyncExitStack, contextmanager
from pathlib import Path
from uuid import uuid4

import httpx
from redis import Redis
from sqlalchemy import select, text

from app.core.security import create_access_token
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.project import Project
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.task import TaskResource
from app.models.user import User
from tests.e2e.sandbox_archive_cleanup import IMAGE, MANAGER, docker, json_response

MODEL = "http://localhost:9999"
MANAGER_LOG = Path("../executor_manager/workspace-manager.log")
STOP = "/api/internal/services/tasks/{}/stop-local-chat"


def container_id(name):
    return docker("inspect", "--format", "{{.Id}}", name).stdout.strip()


def containers_matching(container, *, running=False):
    return docker(
        "ps", "-q" if running else "-aq", "--filter", f"id={container}"
    ).stdout.strip()


@contextmanager
def owner(*, admin=False):
    name = f"project-runtime-delete-{uuid4().hex[:12]}"
    with SessionLocal() as db:
        if admin:
            user = db.query(User).filter_by(user_name="admin").one()
        else:
            user = User(
                user_name=name,
                password_hash="",
                git_info={},
                preferences="{}",
                is_active=True,
            )
            db.add(user)
            db.flush()
        user_id = user.id
        token = create_access_token({"sub": user.user_name, "user_id": user.id})
        db.commit()
    try:
        yield user_id, name, {"Authorization": f"Bearer {token}"}
    finally:
        if not admin:
            with SessionLocal() as db:
                for model in (SubtaskContext, Subtask, TaskResource, Kind, Project):
                    db.query(model).filter_by(user_id=user_id).delete(
                        synchronize_session=False
                    )
                db.query(User).filter_by(id=user_id).delete()
                db.commit()


@contextmanager
def runtime_fixture(user_id, name):
    with SessionLocal() as db:
        project = Project(user_id=user_id, name=name)
        db.add(project)
        db.flush()
        task = TaskResource(
            kind="Task",
            user_id=user_id,
            name=name,
            project_id=project.id,
            json={
                "metadata": {"name": name},
                "spec": {"title": name, "prompt": name},
                "status": {"status": "COMPLETED"},
            },
        )
        db.add(task)
        db.flush()
        project_id, task_id = project.id, task.id
        add_turn(
            db,
            user_id,
            task_id,
            1,
            "standalone",
            "inprocess-chat",
            SubtaskStatus.COMPLETED,
        )
        db.commit()
    try:
        yield project_id, task_id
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
        with SessionLocal() as db:
            subtasks = select(Subtask.id).where(Subtask.task_id == task_id)
            db.query(SubtaskContext).filter(
                SubtaskContext.subtask_id.in_(subtasks)
            ).delete(synchronize_session=False)
            db.query(Subtask).filter_by(task_id=task_id).delete(
                synchronize_session=False
            )
            db.query(TaskResource).filter_by(id=task_id).delete()
            db.query(Project).filter_by(id=project_id).delete()
            db.commit()


def add_turn(db, owner_id, task_id, message_id, namespace, name, status):
    turn = Subtask(
        task_id=task_id,
        user_id=owner_id,
        team_id=0,
        role=SubtaskRole.ASSISTANT,
        title="Project deletion fixture",
        bot_ids=[],
        status=status,
        message_id=message_id,
        executor_name=name,
        executor_namespace=namespace,
    )
    db.add(turn)
    db.flush()
    return turn.id


async def batch(client, project_id, task_id):
    return json_response(
        await client.request(
            "DELETE",
            "/api/tasks/bulk",
            json={"project_id": project_id, "task_ids": [str(task_id)]},
        )
    )


def task_state(task_id):
    with SessionLocal() as db:
        return db.get(TaskResource, task_id).is_active


async def assert_pending(client, project_id, task_id, result):
    assert result["deleted_task_ids"] == [], result
    assert str(task_id) in result["failed_task_ids"] + result["queued_task_ids"], result
    assert task_state(task_id) == TaskResource.STATE_PROJECT_DELETING, result
    path = f"/api/projects/{project_id}/tasks"
    assert not json_response(await client.get(path))["items"]
    visible = json_response(
        await client.get(path, params={"include_pending_cleanup": "true"})
    )
    assert (
        len(visible["items"]) == 1 and visible["items"][0]["pending_cleanup"]
    ), visible
    assert str(visible["items"][0]["task_id"]) == str(task_id), visible


async def assert_deleted(client, project_id, task_id, result):
    assert result["deleted_task_ids"] == [str(task_id)], result
    assert task_state(task_id) == TaskResource.STATE_DELETED, result
    path = f"/api/projects/{project_id}"
    response = await client.delete(path, params={"require_empty": "true"})
    assert response.status_code == 204, response.text
    assert (await client.get(path)).status_code == 404


async def run_manager_cases(api_url):
    with (
        owner(admin=True) as (user_id, name, headers),
        Redis.from_url(os.environ["REDIS_URL"]) as redis,
    ):
        async with (
            httpx.AsyncClient(base_url=api_url, headers=headers, timeout=35) as api,
            httpx.AsyncClient(base_url=MANAGER, timeout=60) as manager,
        ):
            devices = [
                key.decode().split(":", 3)[3]
                for key in redis.scan_iter(f"device:online:{user_id}:*")
                if json.loads(redis.get(key) or "{}")
                .get("runtime_features", {})
                .get("projectTaskClose")
            ]
            assert (
                len(devices) == 1
            ), f"Expected the shard's real local executor: {devices}"
            (device,) = devices
            for case in ("completed", "cleanup-busy", "mixed"):
                with runtime_fixture(user_id, f"{name}-{case}") as (
                    project_id,
                    task_id,
                ):
                    executor_name = executor_id = None
                    if case == "mixed":
                        with SessionLocal() as db:
                            external_turn = add_turn(
                                db,
                                user_id,
                                task_id,
                                2,
                                "default",
                                None,
                                SubtaskStatus.RUNNING,
                            )
                            add_turn(
                                db,
                                user_id,
                                task_id,
                                3,
                                None,
                                f"device-{device}",
                                SubtaskStatus.RUNNING,
                            )
                            db.commit()
                        executor_name = json_response(
                            await manager.post(
                                "/executors/prepare",
                                json={
                                    "task_id": task_id,
                                    "subtask_id": external_turn,
                                    "user": {"name": name},
                                    "executor_type": "docker",
                                    "executor_image": IMAGE,
                                },
                            )
                        )["executor_name"]
                        executor_id = container_id(executor_name)
                        assert containers_matching(executor_id, running=True)
                        with SessionLocal() as db:
                            db.get(Subtask, external_turn).executor_name = executor_name
                            task = db.get(TaskResource, task_id)
                            task.json = {**task.json, "status": {"status": "RUNNING"}}
                            db.commit()
                    sandbox = json_response(
                        await manager.post(
                            "/sandboxes",
                            json={
                                "shell_type": "ClaudeCode",
                                "user_id": user_id,
                                "user_name": name,
                                "timeout": 300,
                                "metadata": {
                                    "task_id": task_id,
                                    "task_type": "sandbox",
                                },
                            },
                        )
                    )
                    assert sandbox["status"] == "running", sandbox
                    sandbox_id = container_id(sandbox["container_name"])
                    assert sandbox_id != executor_id
                    offset = len(MANAGER_LOG.read_text())
                    if case == "cleanup-busy":
                        key = f"wegent-sandbox:lock:task-lifecycle:{task_id}"
                        assert redis.set(key, name, nx=True, ex=60)
                        try:
                            blocked = json_response(
                                await manager.post(
                                    "/sandboxes/cleanup-by-task",
                                    json={
                                        "task_id": task_id,
                                        "archive_before_delete": False,
                                    },
                                )
                            )
                            assert blocked["reason"] == "lifecycle_busy", blocked
                            offset = len(MANAGER_LOG.read_text())
                            await assert_pending(
                                api,
                                project_id,
                                task_id,
                                await batch(api, project_id, task_id),
                            )
                            assert containers_matching(sandbox_id, running=True)
                        finally:
                            redis.delete(key)
                    await assert_deleted(
                        api, project_id, task_id, await batch(api, project_id, task_id)
                    )
                    requests = MANAGER_LOG.read_text()[offset:]
                    cleanup_path = f"Cleanup sandbox by task: task_id={task_id} "
                    assert requests.count(cleanup_path) == (
                        2 if case == "cleanup-busy" else 1
                    ), requests
                    assert (
                        "Received request to delete executor: inprocess-chat "
                        not in requests
                    ), requests
                    containers = [sandbox_id]
                    if executor_name:
                        request = (
                            f"Received request to delete executor: {executor_name} "
                        )
                        assert requests.index(request) < requests.index(
                            cleanup_path
                        ), requests
                        assert redis.exists(
                            f"task:delete-fence:{task_id}"
                        ), "Missing device close fence"
                        containers.append(executor_id)
                    else:
                        assert (
                            "POST /executor-manager/executor/delete" not in requests
                        ), requests
                    for container in containers:
                        assert not containers_matching(container), container
                    print(f"PASS project runtime deletion: {case}", flush=True)


async def register_chat(api, name):
    json_response(
        await api.post(
            "/api/v1/namespaces/default/models",
            json={
                "kind": "Model",
                "metadata": {"name": name, "namespace": "default"},
                "spec": {
                    "modelConfig": {
                        "env": {
                            "model": "openai",
                            "model_id": name,
                            "api_key": "mock-api-key",
                            "base_url": f"{MODEL}/v1",
                        }
                    }
                },
            },
        ),
        201,
    )
    bot = json_response(
        await api.post(
            "/api/bots",
            json={
                "name": name,
                "namespace": "default",
                "shell_name": "Chat",
                "agent_config": {"bind_model": name, "bind_model_type": "user"},
                "system_prompt": "Return the requested text.",
            },
        ),
        201,
    )
    json_response(
        await api.post(
            "/api/teams",
            json={
                "name": name,
                "namespace": "default",
                "bind_mode": ["chat"],
                "requires_workspace": False,
                "bots": [{"bot_id": bot["id"], "role": "worker"}],
            },
        ),
        201,
    )


async def wait_for_model(model, prompt, expected):
    async with asyncio.timeout(20):
        while True:
            rules = json_response(await model.get("/stream-rules"))
            if any(
                rule["matchText"] == prompt and rule["pendingResponses"] == expected
                for rule in rules
            ):
                return
            await asyncio.sleep(0.1)


def find_chat(user_id):
    with SessionLocal() as db:
        task = db.query(TaskResource).filter_by(user_id=user_id, kind="Task").one()
        turn = (
            db.query(Subtask)
            .filter_by(task_id=task.id, role=SubtaskRole.ASSISTANT)
            .one()
        )
        return task.project_id, task.id, turn.result or {}


async def consume_chat(api, payload):
    async with api.stream("POST", "/api/v1/responses", json=payload) as stream:
        assert stream.status_code == 200, await stream.aread()
        async for _ in stream.aiter_lines():
            pass


@contextmanager
def paused_process(pid):
    os.kill(pid, signal.SIGSTOP)
    try:
        yield
    finally:
        os.kill(pid, signal.SIGCONT)


@contextmanager
def mark_pending_before_dispatch(user_id):
    # Place the task in the same state as a committed deletion claim just as
    # the new assistant is persisted, before the public request can dispatch.
    name = f"e2e_project_fence_{user_id}"
    with SessionLocal() as db:
        db.execute(
            text(
                f"""
            CREATE TRIGGER {name} AFTER INSERT ON subtasks FOR EACH ROW
            BEGIN
                IF NEW.user_id = {user_id} AND NEW.role = 'ASSISTANT' THEN
                    UPDATE tasks SET is_active = 4 WHERE id = NEW.task_id;
                END IF;
            END
        """
            )
        )
        db.commit()
    try:
        yield
    finally:
        with SessionLocal() as db:
            db.execute(text(f"DROP TRIGGER IF EXISTS {name}"))
            db.commit()


async def run_package_cases(api_url, state, python_log):
    for case in ("stop", "stop-timeout", "dispatch-fence"):
        with owner() as (user_id, name, headers):
            async with AsyncExitStack() as stack:
                api = await stack.enter_async_context(
                    httpx.AsyncClient(
                        base_url=api_url,
                        headers=headers,
                        timeout=35,
                    )
                )
                model = await stack.enter_async_context(
                    httpx.AsyncClient(base_url=MODEL, timeout=5)
                )
                await register_chat(api, name)
                payload = {"model": f"default#{name}", "input": name, "stream": True}
                json_response(
                    await model.post(
                        "/stream-rules",
                        json={
                            "matchText": name,
                            "responseContent": "held",
                            "holdResponse": True,
                        },
                    )
                )
                stack.push_async_callback(
                    model.delete, "/stream-rules", params={"matchText": name}
                )
                if case == "dispatch-fence":
                    with mark_pending_before_dispatch(user_id):
                        response = await api.post(
                            "/api/v1/responses", json=payload, timeout=15
                        )
                    assert response.status_code == 409, response.text
                    assert (
                        response.json()["detail"]
                        == "Assistant subtask is no longer dispatchable"
                    )
                    project, task, result = find_chat(user_id)
                    assert task_state(task) == TaskResource.STATE_PROJECT_DELETING
                    assert "_embedded_chat_dispatch" not in result
                    await wait_for_model(model, name, 0)
                    captured = json_response(await model.get("/captured-requests"))
                    assert not any(
                        request["method"] == "POST"
                        and request["url"] in {"/v1/chat/completions", "/v1/responses"}
                        and name in json.dumps(request["body"])
                        for request in captured
                    ), "A fenced Chat turn reached the model"
                    await assert_deleted(
                        api, project, task, await batch(api, project, task)
                    )
                else:
                    async with asyncio.TaskGroup() as group:
                        stream = group.create_task(consume_chat(api, payload))
                        await wait_for_model(model, name, 1)
                        project, task, result = find_chat(user_id)
                        assert result.get("_embedded_chat_dispatch") is True, result
                        offset = len(python_log.read_text())
                        if case == "stop-timeout":
                            pid = int(
                                dict(
                                    line.split("=", 1)
                                    for line in state.read_text().splitlines()
                                )["python"]
                            )
                            with paused_process(pid):
                                pending = await batch(api, project, task)
                                await assert_pending(api, project, task, pending)
                                assert (
                                    not stream.done()
                                ), "Chat should still be running while Python is paused"
                            internal_headers = {
                                "Authorization": f"Bearer {os.environ['E2E_INTERNAL_SERVICE_TOKEN']}"
                            }
                            stopped = await api.post(
                                STOP.format(task),
                                headers=internal_headers,
                                json={"timeout": 5},
                            )
                            assert stopped.status_code == 204, stopped.text
                            await asyncio.wait_for(stream, 15)
                        await assert_deleted(
                            api, project, task, await batch(api, project, task)
                        )
                        await asyncio.wait_for(stream, 15)
                        await wait_for_model(model, name, 0)
                        stop_path = re.escape(STOP.format(task))
                        assert re.search(
                            rf"response: POST {stop_path} .*\b204\s",
                            python_log.read_text()[offset:],
                        ), "Python never acknowledged the project deletion's stop-local-chat request"
                print(f"PASS project runtime deletion: {case}", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["manager", "package"])
    parser.add_argument("--state", type=Path)
    parser.add_argument("--python-log", type=Path)
    args = parser.parse_args()
    url = os.environ["E2E_API_URL"]
    if args.mode == "manager":
        asyncio.run(run_manager_cases(url))
    else:
        if args.state is None or args.python_log is None:
            parser.error("package mode requires --state and --python-log")
        asyncio.run(run_package_cases(url, args.state, args.python_log))


if __name__ == "__main__":
    main()
