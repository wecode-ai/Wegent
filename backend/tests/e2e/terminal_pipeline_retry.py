# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise model overrides on a failed pipeline turn through the real gateway."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING

import socketio

from app.db.session import SessionLocal
from app.models.subtask import Subtask, SubtaskStatus
from app.models.task import TaskResource

if TYPE_CHECKING:
    from tests.e2e.terminal_handoff_gateway import TerminalHandoffGateway


async def _retry_pipeline_turn(
    case: TerminalHandoffGateway, task_id: int, subtask_id: int, model_name: str
) -> dict:
    client = socketio.AsyncClient(reconnection=False)
    await client.connect(
        str(case.api.base_url),
        auth={"token": case.token},
        namespaces=["/chat"],
        transports=["websocket"],
    )
    try:
        return await client.call(
            "chat:retry",
            {
                "task_id": task_id,
                "subtask_id": subtask_id,
                "use_model_override": True,
                "force_override_bot_model": model_name,
                "force_override_bot_model_type": "user",
            },
            namespace="/chat",
            timeout=10,
        )
    finally:
        await client.disconnect()


def assert_pipeline_retry(case: TerminalHandoffGateway) -> None:
    team_id, bots = case._create_team(pipeline=True)
    model_name = f"{case.marker}-retry"
    case._json(
        case.api.post(
            "/api/v1/namespaces/default/models",
            json={
                "kind": "Model",
                "metadata": {"name": model_name, "namespace": "default"},
                "spec": {
                    "modelConfig": {
                        "env": {
                            "model": "openai",
                            "model_id": model_name,
                            "api_key": "mock-api-key",
                            "base_url": f"{case.model.base_url}v1",
                        }
                    }
                },
            },
        ),
        201,
    )
    answer = f"{case.marker}-retried"
    case._json(
        case.model.post(
            "/stream-rules",
            json={"matchText": case.marker, "responseContent": answer},
        )
    )
    for binding in ([bots[1]], [], [bots[0]]):
        with case.subTest(binding=binding):
            task_id, subtask_id = case._seed_running_stage(
                team_id, bots[1], suffix=f"-{len(case._model_requests())}"
            )
            with SessionLocal() as db:
                task = db.get(TaskResource, task_id)
                task.json = {
                    **task.json,
                    "spec": {**task.json["spec"], "currentStage": 1},
                    "status": {"status": "FAILED"},
                }
                subtask = db.get(Subtask, subtask_id)
                subtask.bot_ids = binding
                subtask.status = SubtaskStatus.FAILED
                subtask.error_message = "API Error: 403 model quota exhausted"
                db.commit()

            previous_calls = len(case._model_requests())
            retry = asyncio.run(
                _retry_pipeline_turn(case, task_id, subtask_id, model_name)
            )
            if binding == [bots[0]]:
                case.assertIn("error", retry)
                case.assertEqual(len(case._model_requests()), previous_calls)
                continue

            case.assertTrue(retry.get("success"), retry)
            case._wait_for(
                lambda: case._snapshot(task_id)[1][-1]["status"] == "COMPLETED",
                timeout=10,
            )
            task, rows = case._snapshot(task_id)
            case.assertEqual(task["spec"]["currentStage"], 1)
            case.assertEqual(len(rows), 2)
            case.assertEqual(rows[-1]["id"], subtask_id)
            case.assertEqual(rows[-1]["bot_ids"], binding)
            case.assertEqual(rows[-1]["result"]["value"], answer)
            captures = case._model_requests()[previous_calls:]
            case.assertEqual(len(captures), 1)
            case.assertEqual(captures[0]["body"]["model"], model_name)
            case.assertIn(
                "Return the requested response for stage 1.",
                json.dumps(captures[0]["body"]),
            )
