# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise project deletion through the Platform E2E hybrid gateway."""

import argparse
import asyncio
import json
import os
from collections.abc import Iterator
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager
from pathlib import Path
from uuid import uuid4

import httpx
from e2e._runtime_tools import IMAGE, MANAGER, docker, json_response
from redis import Redis
from sqlalchemy import select, text

from app.core.security import create_access_token
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.task import TaskResource
from app.models.user import User

MODEL = "http://localhost:9999"
MANAGER_LOG = Path("../executor_manager/workspace-manager.log")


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
                for model in (SubtaskContext, Subtask, TaskResource, Kind):
                    db.query(model).filter_by(user_id=user_id).delete(
                        synchronize_session=False
                    )
                db.execute(
                    text("DELETE FROM projects WHERE user_id = :owner"),
                    {"owner": user_id},
                )
                db.query(User).filter_by(id=user_id).delete()
                db.commit()


@asynccontextmanager
async def runtime_fixture(api, user_id, name):
    project = json_response(await api.post("/api/projects", json={"name": name}), 201)
    project_id = project["id"]
    try:
        with completed_task(user_id, name, project_id) as task_id:
            yield project_id, task_id
    finally:
        # The public delete is asserted separately and leaves a tombstone.
        with SessionLocal() as db:
            db.execute(
                text("DELETE FROM projects WHERE id = :id AND user_id = :owner"),
                {"id": project_id, "owner": user_id},
            )
            db.commit()


@contextmanager
def completed_task(user_id, name, project_id):
    with SessionLocal() as db:
        task = TaskResource(
            kind="Task",
            user_id=user_id,
            name=name,
            project_id=project_id,
            json={
                "metadata": {"name": name},
                "spec": {"title": name, "prompt": name},
                "status": {"status": "COMPLETED"},
            },
        )
        db.add(task)
        db.flush()
        task_id = task.id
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
        yield task_id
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


async def batch(client, project_id, *task_ids):
    return json_response(
        await client.request(
            "DELETE",
            "/api/tasks/bulk",
            json={
                "project_id": project_id,
                "task_ids": [str(task_id) for task_id in task_ids],
            },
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


def seed_personal_history(
    user_id: int, other_id: int
) -> tuple[set[int], dict[int, int], int]:
    with SessionLocal() as db:

        def task(**columns: object) -> TaskResource:
            fields = {"user_id": user_id, "kind": "Task", "json": {"spec": {}}}
            return TaskResource(name=uuid4().hex, **(fields | columns))

        protected = [
            task(user_id=other_id),
            task(project_id=1, is_active=TaskResource.STATE_ACTIVE),
            task(client_origin="wework"),
            task(is_group_chat=True),
            task(json={"spec": {"is_group_chat": True}}),
            task(namespace="system"),
            task(kind="Workspace"),
            task(is_active=TaskResource.STATE_ARCHIVED),
        ]
        personal = [task() for _ in range(51)]
        db.add_all(protected + personal)
        db.flush()
        ids = {row.id for row in personal}
        preserved = {row.id: row.is_active for row in protected}
        turn = add_turn(db, user_id, max(ids), 1, None, None, SubtaskStatus.COMPLETED)
        db.commit()
        return ids, preserved, turn


@contextmanager
def reject_personal_delete(user_id: int) -> Iterator[None]:
    # Exercise the real rollback when the only remaining delete fails.
    name = f"e2e_personal_delete_{user_id}"
    with SessionLocal() as db:
        db.execute(
            text(
                f"""
                CREATE TRIGGER {name} BEFORE UPDATE ON tasks FOR EACH ROW
                BEGIN
                    IF OLD.user_id = {user_id} AND NEW.is_active = 0 THEN
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'blocked delete';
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


def deleted_personal_ids(ids: set[int], preserved: dict[int, int]) -> set[int]:
    with SessionLocal() as db:
        rows = (
            db.query(TaskResource)
            .filter(TaskResource.id.in_(ids | preserved.keys()))
            .all()
        )
        assert len(rows) == len(ids) + len(preserved)
        deleted = set()
        for row in rows:
            if row.id in preserved:
                assert row.is_active == preserved[row.id], row.id
            elif row.is_active == TaskResource.STATE_DELETED:
                assert row.json["status"]["status"] == "DELETE", row.id
                deleted.add(row.id)
            else:
                assert row.is_active == TaskResource.STATE_ACTIVE, row.id
        return deleted


async def run_personal_deletion(api_url: str) -> None:
    with owner() as (user_id, _, headers), owner() as (other_id, _, _):
        ids, preserved, turn = seed_personal_history(user_id, other_id)
        path = "/api/tasks/all"
        async with httpx.AsyncClient(
            base_url=api_url, headers=headers, timeout=35
        ) as api:
            first = json_response(await api.delete(path))
            assert first["count"] == 50, first
            deleted = deleted_personal_ids(ids, preserved)
            assert len(deleted) == 50, deleted
            assert first["next_after_id"] == str(max(deleted)), first
            params = {"after_id": first["next_after_id"]}

            with reject_personal_delete(user_id):
                failed = await api.delete(path, params=params)
                assert failed.status_code == 500, failed.text
            assert deleted_personal_ids(ids, preserved) == deleted
            with SessionLocal() as db:
                assert db.get(Subtask, turn).status == SubtaskStatus.COMPLETED

            last = json_response(await api.delete(path, params=params))
            assert last["count"] == 1 and last["next_after_id"] == str(max(ids)), last
            assert deleted_personal_ids(ids, preserved) == ids
            with SessionLocal() as db:
                assert db.get(Subtask, turn).status == SubtaskStatus.DELETE

            for query in ({"after_id": last["next_after_id"]}, {}):
                empty = json_response(await api.delete(path, params=query))
                assert empty["count"] == 0 and "next_after_id" not in empty, empty
            assert deleted_personal_ids(ids, preserved) == ids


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
                async with runtime_fixture(api, user_id, f"{name}-{case}") as (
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


async def consume_chat(api, payload):
    async with api.stream("POST", "/api/v1/responses", json=payload) as stream:
        assert stream.status_code == 200, await stream.aread()
        async for _ in stream.aiter_lines():
            pass


async def assert_running_chat_retained(api, model, user_id, name, payload):
    async with asyncio.TaskGroup() as group:
        stream = group.create_task(consume_chat(api, payload))
        await wait_for_model(model, name, 1)
        project, task, result = find_chat(user_id)
        assert result.get("_embedded_chat_dispatch") is True, result
        with completed_task(user_id, f"{name}-completed", project) as finished_task:
            response = await batch(api, project, task, finished_task)
            assert response["deleted_task_ids"] == [str(finished_task)]
            assert response["retained_chat_task_ids"] == [str(task)]
            assert task_state(finished_task) == TaskResource.STATE_DELETED
            assert task_state(task) == TaskResource.STATE_ACTIVE
            assert not stream.done(), "Bulk delete interrupted the running Chat"
            folder_path = f"/api/projects/{project}"
            assert (await api.get(folder_path)).status_code == 200
            assert (
                await api.delete(folder_path, params={"require_empty": "true"})
            ).status_code == 409
            json_response(
                await model.post("/stream-rules/release", json={"matchText": name})
            )
            await asyncio.wait_for(stream, 15)
            with SessionLocal() as db:
                assert (
                    db.query(Subtask)
                    .filter_by(task_id=task, role=SubtaskRole.ASSISTANT)
                    .one()
                    .status
                    == SubtaskStatus.COMPLETED
                ), "The retained Chat did not complete normally"
            assert task_state(task) == TaskResource.STATE_ACTIVE
            await assert_deleted(api, project, task, await batch(api, project, task))


async def run_package_cases(api_url, *, retain_running_chat=False):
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
            if retain_running_chat:
                await assert_running_chat_retained(api, model, user_id, name, payload)
                return
            with mark_pending_before_dispatch(user_id):
                response = await api.post("/api/v1/responses", json=payload, timeout=15)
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
            await assert_deleted(api, project, task, await batch(api, project, task))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["manager", "package"])
    args = parser.parse_args()
    url = os.environ["E2E_API_URL"]
    if args.mode == "manager":
        asyncio.run(run_manager_cases(url))
        asyncio.run(run_personal_deletion(url))
    else:
        asyncio.run(run_package_cases(url))
        asyncio.run(run_package_cases(url, retain_running_chat=True))


if __name__ == "__main__":
    main()
