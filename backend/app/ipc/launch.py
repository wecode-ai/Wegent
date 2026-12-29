# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Private task operations for callers that own their domain transactions."""

import asyncio
import json
import secrets
from datetime import datetime

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, PositiveInt, StrictBool, TypeAdapter
from sqlalchemy.orm import Session

from app.ipc.client import post, post_async, socket_path
from app.ipc.session import has_pending_writes
from app.schemas.task import TaskCreate
from shared.models.execution import ExecutionRequest


class TaskId(BaseModel):
    task_id: PositiveInt


class Assistant(BaseModel):
    id: int
    status: str
    updated_at: datetime
    error_message: str | None
    result: dict | None


_ASSISTANTS = TypeAdapter(list[Assistant])
_STATES = TypeAdapter(dict[int, str])


def _mutation(path: str, endpoint: str, payload: dict, *, timeout: float = 5) -> int:
    try:
        return TaskId.model_validate_json(
            post(path, endpoint, payload, timeout=timeout)
        ).task_id
    except (httpx.ConnectError, httpx.ConnectTimeout):
        raise HTTPException(503, "Task service unavailable") from None
    except httpx.HTTPStatusError as exc:
        response = exc.response
        try:
            detail = response.json()["detail"]
        except (ValueError, TypeError, KeyError):
            detail = "Task operation failed"
        raise HTTPException(response.status_code, detail) from exc
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "Task operation outcome unknown") from exc


def _check_boundary(db: Session) -> None:
    if has_pending_writes(db):
        raise RuntimeError("Task mutation requires a clean transaction boundary")


def reserve(db: Session, user_id: int) -> int:
    path = socket_path()
    _check_boundary(db)
    return _mutation(path, "/uds/tasks/reserve", {"user_id": user_id})


def launch_reserved(
    *, db: Session, obj_in: TaskCreate, user_id: int, task_id: int, namespace: str
) -> None:
    """Promote the committed reservation and enqueue its first coding turn once."""
    _check_boundary(db)
    payload = obj_in.model_dump(
        mode="json",
        include={
            "team_id",
            "title",
            "prompt",
            "git_url",
            "git_repo",
            "git_domain",
            "git_repo_id",
            "branch_name",
            "source",
            "auto_delete_executor",
            "model_id",
            "force_override_bot_model",
            "force_override_bot_model_type",
            "client_origin",
        },
    )
    payload.update(user_id=user_id, task_id=task_id, namespace=namespace)
    result = _mutation(
        socket_path(), "/uds/tasks/reserved-session", payload, timeout=30
    )
    if result != task_id:
        raise HTTPException(502, "Unexpected reserved task response")


async def cancel(db: Session, user_id: int, task_id: int) -> None:
    path = socket_path()
    _check_boundary(db)
    result = await asyncio.to_thread(
        _mutation, path, "/uds/tasks/cancel", {"user_id": user_id, "task_id": task_id}
    )
    if result != task_id:
        raise HTTPException(502, "Unexpected task cancellation response")


class Started(BaseModel):
    changed: StrictBool


def start_subscription(db: Session, execution_id: int) -> bool:
    path = socket_path()
    _check_boundary(db)
    started = Started.model_validate_json(
        post(path, "/uds/subscriptions/start", {"execution_id": execution_id})
    )
    if started.changed:
        # The existing worker takes fresh lifecycle locks after this commit.
        db.commit()
    return started.changed


def states(db: Session, ids: list[int]) -> dict[int, str]:
    path = socket_path()
    result = {}
    for i in range(0, len(ids), 500):
        result.update(
            _STATES.validate_json(
                post(path, "/uds/tasks/states", {"ids": ids[i : i + 500]})
            )
        )
    return result


def assistants(db: Session, ids: list[int]) -> list[Assistant]:
    path = socket_path()
    result = []
    for i in range(0, len(ids), 500):
        result.extend(
            _ASSISTANTS.validate_json(
                post(path, "/uds/tasks/assistants", {"ids": ids[i : i + 500]})
            )
        )
    return result


class Agent(BaseModel):
    id: PositiveInt
    name: str
    namespace: str


class ExecutionIds(TaskId):
    assistant_subtask_id: PositiveInt


class CreatedSession(ExecutionIds):
    user_subtask_id: PositiveInt
    task_json: dict
    message_id: PositiveInt
    bot_ids: list[PositiveInt]
    executor_name: str
    executor_namespace: str


async def knowledge_preflight(user_id: int, name: str, namespace: str) -> Agent:
    try:
        raw = await post_async(
            socket_path(),
            "/uds/tasks/knowledge-preflight",
            dict(user_id=user_id, name=name, namespace=namespace),
        )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code not in (400, 403, 404):
            raise
        raise ValueError(exc.response.json()["detail"]) from exc
    return Agent.model_validate_json(raw)


def repair(user_id: int, name: str) -> ExecutionIds | None:
    return TypeAdapter(ExecutionIds | None).validate_json(
        post(
            socket_path(),
            "/uds/tasks/knowledge-repair",
            dict(user_id=user_id, name=name),
        )
    )


async def knowledge_session(db: Session, user, team: Agent, params) -> CreatedSession:
    _check_boundary(db)
    payload = dict(
        user_id=user.id,
        user_name=user.user_name,
        team_id=team.id,
        team_name=team.name,
        team_namespace=team.namespace,
        task_name=params.task_name,
        title=params.title,
        message=params.message,
        source=params.source,
        client_origin=params.client_origin,
        knowledge_base_id=params.knowledge_base_id,
        document_ids=params.document_ids,
        artifact_id=params.artifact_id,
        attempt=params.attempt,
    )
    created = CreatedSession.model_validate_json(
        await post_async(
            socket_path(), "/uds/tasks/knowledge-session", payload, timeout=30
        )
    )
    db.commit()
    metadata = created.task_json["metadata"]
    labels = metadata["labels"]
    if (
        metadata["name"] != params.task_name
        or labels["artifactId"] != params.artifact_id
        or labels["artifactAttempt"] != str(params.attempt)
        or labels["source"] != params.source
    ):
        raise RuntimeError("Created knowledge session does not match its task")
    return created


async def execution_request(
    session: CreatedSession, team_id: int, user_id: int, message: str
) -> ExecutionRequest:
    payload = {
        **session.model_dump(),
        "user_id": user_id,
        "team_id": team_id,
        "message": message,
        "request_id": secrets.token_hex(4),
        "project_id": 0,
        "web_runtime_guidance": False,
    }
    raw = await post_async(
        socket_path(), "/uds/tasks/execution-request", payload, timeout=30
    )
    data = json.loads(raw)
    if (
        not isinstance(data, dict)
        or not data.get("model_config")
        or not data.get("bot")
    ):
        raise ValueError("Invalid execution request")
    request = ExecutionRequest.from_dict(data)
    if (
        request.task_id,
        request.subtask_id,
        request.user_subtask_id,
        request.user_id,
        request.team_id,
    ) != (
        session.task_id,
        session.assistant_subtask_id,
        session.user_subtask_id,
        user_id,
        team_id,
    ):
        raise ValueError("Mismatched execution turn")
    return request


async def dispatch(request: ExecutionRequest) -> None:
    """Wait for queue admission. The Rust supervisor owns terminal persistence."""
    acknowledged = TaskId.model_validate_json(
        await post_async(
            socket_path(), "/uds/tasks/dispatch", request.to_dict(), timeout=30
        )
    )
    if acknowledged.task_id != request.task_id:
        raise RuntimeError("Dispatch response does not match the prepared task")
