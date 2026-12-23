# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise terminal handoff through the real hybrid gateway and Chat Shell."""

import asyncio
import faulthandler
import json
import os
import threading
import time
import unittest
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any, TypeVar

import httpx
import socketio
from redis import Redis
from sqlalchemy import text

from app.core.security import create_access_token
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.task import TaskResource
from app.models.user import User
from tests.e2e.terminal_handoff_cancel_protocol import (
    assert_cancel_intent_protocol,
    cancel_is_waiting,
    terminal_is_waiting,
)
from tests.e2e.terminal_handoff_frames import (
    assert_intermediate_frames,
    assert_recovered_terminal_frames,
    publish_callback_probe,
)
from tests.e2e.terminal_pipeline_retry import assert_pipeline_retry
from tests.e2e.terminal_response_attachments import assert_response_attachments

T = TypeVar("T")


class TerminalHandoffGateway(unittest.TestCase):
    def setUp(self) -> None:
        self.marker = f"terminal-{uuid.uuid4().hex[:16]}"
        with SessionLocal() as db:
            user = User(
                user_name=self.marker,
                password_hash="",
                git_info={},
                preferences="{}",
                is_active=True,
            )
            db.add(user)
            db.commit()
            self.user_id = user.id
            token = create_access_token({"sub": user.user_name, "user_id": user.id})
        self.token = token
        self.addCleanup(self._cleanup_rows)
        self.api = httpx.Client(
            base_url=os.environ["E2E_API_URL"],
            headers={"Authorization": f"Bearer {token}"},
            timeout=30,
            trust_env=False,
        )
        self.model = httpx.Client(
            base_url=f'{os.environ.get("E2E_MODEL_URL", "http://localhost:9999")}/e2e/{self.marker}',
            timeout=10,
            trust_env=False,
        )
        self.redis = Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
        for client in (self.api, self.model, self.redis):
            self.addCleanup(client.close)
        self.assertTrue(self.redis.ping())
        self.assertEqual(self._json(self.model.get("/health"))["status"], "ok")

    def _cleanup_rows(self) -> None:
        with SessionLocal() as db:
            for model in (SubtaskContext, Subtask, TaskResource, Kind):
                db.query(model).filter(model.user_id == self.user_id).delete(
                    synchronize_session=False
                )
            db.query(User).filter(User.id == self.user_id).delete()
            db.commit()

    def _json(self, response: httpx.Response, status: int = 200) -> Any:
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def _model_requests(self) -> list[dict]:
        return [
            capture
            for capture in self._json(self.model.get("/captured-requests"))
            if capture["method"] == "POST"
            and capture["url"] in {"/v1/chat/completions", "/v1/responses"}
        ]

    def test_response_attachments_reach_the_vision_model(self) -> None:
        assert_response_attachments(self)

    def _create_team(self, *, pipeline: bool, stages: int = 2) -> tuple[int, list[int]]:
        self._json(
            self.api.post(
                "/api/v1/namespaces/default/models",
                json={
                    "kind": "Model",
                    "metadata": {"name": self.marker, "namespace": "default"},
                    "spec": {
                        "modelCapabilities": {"supportsImage": True},
                        "modelConfig": {
                            "env": {
                                "model": "openai",
                                "model_id": "terminal-e2e-model",
                                "api_key": "mock-api-key",
                                "base_url": f"{self.model.base_url}v1",
                            }
                        },
                    },
                },
            ),
            201,
        )
        bots = [
            self._json(
                self.api.post(
                    "/api/bots",
                    json={
                        "name": f"{self.marker}-{stage}",
                        "namespace": "default",
                        "shell_name": "Chat",
                        "agent_config": {
                            "bind_model": self.marker,
                            "bind_model_type": "user",
                        },
                        "system_prompt": f"Return the requested response for stage {stage}.",
                    },
                ),
                201,
            )
            for stage in range(stages if pipeline else 1)
        ]
        config = {
            "name": self.marker,
            "namespace": "default",
            "requires_workspace": False,
            "bind_mode": ["chat"],
            "bots": [
                {
                    "bot_id": bot["id"],
                    "role": "leader" if pipeline and stage == 0 else "worker",
                    "bot_prompt": "",
                    "requireConfirmation": False,
                    "contextPassing": "original_and_previous",
                }
                for stage, bot in enumerate(bots)
            ],
        }
        if pipeline:
            config["workflow"] = {"mode": "pipeline", "leader_bot_id": bots[0]["id"]}
        team = self._json(self.api.post("/api/teams", json=config), 201)
        return team["id"], [bot["id"] for bot in bots]

    def _seed_running_stage(
        self, team_id: int, bot_id: int, *, suffix: str = "", chat_shell: bool = False
    ) -> tuple[int, int]:
        with SessionLocal() as db:
            task = TaskResource(
                user_id=self.user_id,
                kind="Task",
                name=self.marker + suffix,
                namespace="default",
                is_active=TaskResource.STATE_ACTIVE,
                json={
                    "kind": "Task",
                    "metadata": {
                        "name": self.marker + suffix,
                        "namespace": "default",
                        "labels": {"source": "chat_shell"} if chat_shell else {},
                    },
                    "spec": {
                        "title": self.marker,
                        "prompt": self.marker,
                        "currentStage": 0,
                        "workspaceRef": {"name": self.marker, "namespace": "default"},
                        "teamRef": {
                            "name": self.marker,
                            "namespace": "default",
                            "user_id": self.user_id,
                        },
                    },
                    "status": {"status": "RUNNING"},
                },
            )
            db.add(task)
            db.flush()
            rows = [
                Subtask(
                    task_id=task.id,
                    user_id=self.user_id,
                    team_id=team_id,
                    bot_ids=[bot_id],
                    role=role,
                    status=status,
                    title=self.marker,
                    prompt=prompt,
                    message_id=index,
                    parent_id=index - 1,
                )
                for index, (role, status, prompt) in enumerate(
                    [
                        (SubtaskRole.USER, SubtaskStatus.COMPLETED, self.marker),
                        (SubtaskRole.ASSISTANT, SubtaskStatus.RUNNING, ""),
                    ],
                    start=1,
                )
            ]
            db.add_all(rows)
            db.flush()
            task_id, subtask_id = task.id, rows[-1].id
            db.commit()
        return task_id, subtask_id

    def _snapshot(self, task_id: int) -> tuple[dict, list[dict]]:
        with SessionLocal() as db:
            task = db.get(TaskResource, task_id)
            subtasks = (
                db.query(Subtask)
                .filter(Subtask.task_id == task_id)
                .order_by(Subtask.message_id)
                .all()
            )
            return task.json, [
                {
                    "id": row.id,
                    "status": row.status.value,
                    "role": row.role.value,
                    "result": row.result,
                    "bot_ids": row.bot_ids,
                    "parent": row.parent_id,
                    "message": row.message_id,
                }
                for row in subtasks
            ]

    @contextmanager
    def _reject_redis_publish(self) -> Iterator[None]:
        self.redis.execute_command("ACL", "SETUSER", "default", "-publish")
        try:
            yield
        finally:
            self.redis.execute_command("ACL", "SETUSER", "default", "+publish")

    @contextmanager
    def _interrupt_handoff(
        self, task_id: int, *, after_pair: bool = False
    ) -> Iterator[None]:
        if after_pair:
            # Rust publishes terminal frames after committing the pair and before
            # dispatch. Its RUNNING update occurs after receiver acknowledgement.
            with self._reject_redis_publish():
                yield
            return
        name = self.marker.replace("-", "_")
        with SessionLocal() as db:
            db.execute(
                text(
                    f"""
                    CREATE TRIGGER {name} BEFORE INSERT ON subtasks
                    FOR EACH ROW BEGIN
                        IF NEW.task_id = {task_id:d} AND NEW.role = 'ASSISTANT' THEN
                            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E2E handoff write rejected';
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
                db.execute(text(f"DROP TRIGGER {name}"))
                db.commit()

    @contextmanager
    def _block_pipeline_receiver(
        self, task_id: int, assistant_id: int
    ) -> Iterator[None]:
        # A previous worker owns the dispatch identity. Force a rejected
        # delivery before this callback can receive an acknowledgement.
        key = f"wegent:lock:pipeline-execution:{task_id}:{assistant_id}"
        self.assertTrue(self.redis.set(key, "fixture", nx=True, ex=20))
        try:
            yield
        finally:
            self.redis.delete(key)

    def _callback(
        self,
        task_id: int,
        subtask_id: int,
        answer: str,
        *,
        single: bool,
        fail: bool = False,
    ) -> dict:
        event = {
            "event_type": "response.completed",
            "task_id": task_id,
            "subtask_id": subtask_id,
            "data": {
                "response": {
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": answer}],
                        }
                    ],
                }
            },
        }
        # Rust handles both routes. Only the batch reports failures in HTTP 200.
        if single:
            return self._json(
                self.api.post("/api/internal/callback", json=event),
                500 if fail else 200,
            )
        result = self._json(self.api.post("/api/internal/callback/batch", json=[event]))
        self.assertEqual(result["status"], "partial" if fail else "ok", result)
        return result

    def _wait_for(self, check: Callable[[], T | None], timeout: float = 15) -> T:
        deadline = time.monotonic() + timeout
        while True:
            if value := check():
                return value
            self.assertLess(time.monotonic(), deadline, f"Timed out in {self.id()}")
            time.sleep(0.05)

    def test_batch_validates_before_processing_and_counts_lifecycle_events(
        self,
    ) -> None:
        team_id, bots = self._create_team(pipeline=False)
        task_id, subtask_id = self._seed_running_stage(team_id, bots[0])
        path = "/api/internal/callback/batch"
        lifecycle = {
            "event_type": "response.in_progress",
            "task_id": task_id,
            "subtask_id": subtask_id,
        }
        done = {
            **lifecycle,
            "event_type": "response.completed",
            "data": {"response": {"status": "completed", "output": []}},
        }
        before = self._snapshot(task_id)
        invalid = self.api.post(path, json=[done, {**lifecycle, "data": 1}])
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(invalid.json()["detail"][0]["loc"], ["body", 1, "data"])
        self.assertEqual(self._snapshot(task_id), before)
        result = self._json(self.api.post(path, json=[lifecycle, done, done]))
        self.assertEqual(
            result, {"status": "ok", "message": "Processed 1 events, 2 skipped"}
        )
        self.assertEqual(self._snapshot(task_id)[1][-1]["status"], "COMPLETED")

    def test_batch_callback_retries_pipeline_handoff_once(self) -> None:
        self._retry_pipeline_handoff(single=False)

    def test_rust_callback_retries_pipeline_handoff_once(self) -> None:
        self._retry_pipeline_handoff(single=True)

    def test_batch_does_not_recover_cancelled_pipeline(self) -> None:
        self._cancel_pipeline_recovery(single=False)

    def test_rust_does_not_recover_cancelled_pipeline(self) -> None:
        self._cancel_pipeline_recovery(single=True)

    def _cancel_pipeline_recovery(self, *, single: bool) -> None:
        team_id, bots = self._create_team(pipeline=True)
        queue = "wegent:terminal-delivery:pending:rust"
        for after_pair in (False, True):
            with self.subTest(after_pair=after_pair):
                task_id, source_id = self._seed_running_stage(
                    team_id,
                    bots[0],
                    suffix=f"-{int(after_pair)}",
                    chat_shell=True,
                )
                self._assert_cancelled_handoff(
                    task_id, source_id, queue, single=single, after_pair=after_pair
                )

    def _assert_cancelled_handoff(
        self,
        task_id: int,
        source_id: int,
        queue: str,
        *,
        single: bool,
        after_pair: bool,
    ) -> None:
        answer = f"{self.marker}-stage-one"
        member = f"{task_id}:{source_id}"
        marker = f"terminal-delivery-callback-{source_id}"
        with self._interrupt_handoff(task_id, after_pair=after_pair):
            self._callback(task_id, source_id, answer, single=single, fail=True)
            self.assertIsNotNone(self.redis.zscore(queue, member))
            self.assertTrue(
                self.redis.zadd(queue, {member: time.time() + 120}, ch=True)
            )
            before, original = self._snapshot(task_id)
            self.assertEqual(before["status"]["status"], "PENDING")
            self.assertEqual(before["spec"]["currentStage"], int(after_pair))
            self.assertIn(marker, before["metadata"]["labels"])
            self.assertEqual(len(original), 4 if after_pair else 2)
            self.assertEqual(original[1]["status"], "COMPLETED")
            self.assertEqual(original[1]["result"]["value"], answer)
            if after_pair:
                self.assertEqual(original[-1]["status"], "PENDING")
        cancelled = self._json(self.api.post(f"/api/tasks/{task_id}/cancel"))
        self.assertEqual(cancelled["status"], "CANCELLED")
        _, expected_rows = self._snapshot(task_id)
        if after_pair:
            self.assertEqual(expected_rows[-1]["status"], "CANCELLED")

        self.assertTrue(self.redis.zadd(queue, {member: 0}, ch=True))
        self._wait_for(lambda: self.redis.zscore(queue, member) is None)
        self._callback(task_id, source_id, "late completion", single=single)
        after, rows = self._snapshot(task_id)
        self.assertEqual(after["status"]["status"], "CANCELLED")
        self.assertEqual(after["spec"]["currentStage"], int(after_pair))
        self.assertEqual(rows[:2], original[:2])
        self.assertEqual(rows, expected_rows)
        self.assertNotIn(marker, after["metadata"]["labels"])
        self.assertNotIn("pipelinePendingHandoff", after["metadata"]["labels"])
        with SessionLocal() as db:
            self.assertIsNone(
                db.query(Kind)
                .filter_by(kind="PipelineRecovery", namespace="internal", name=member)
                .one_or_none()
            )
        self.assertFalse(self._model_requests())

    def _retry_pipeline_handoff(self, *, single: bool) -> None:
        team_id, bot_ids = self._create_team(pipeline=True)
        task_id, subtask_id = self._seed_running_stage(team_id, bot_ids[0])
        answer = f"{self.marker}-stage-one"
        second_answer = f"{self.marker}-stage-two"
        self._json(
            self.model.post(
                "/stream-rules",
                json={"matchText": answer, "responseContent": second_answer},
            )
        )
        socket_messages = self.redis.pubsub()
        self.addCleanup(socket_messages.close)
        socket_messages.subscribe("socketio")
        self._wait_for(lambda: socket_messages.get_message(timeout=0.1))
        # The shared channel also carries ACK probes unrelated to this task.
        publish_callback_probe(self)

        with self._interrupt_handoff(task_id):
            self._callback(task_id, subtask_id, answer, single=single, fail=True)
        before, original = self._snapshot(task_id)
        self.assertEqual(before["spec"]["currentStage"], 0, before)
        self.assertEqual(before["status"]["status"], "PENDING", before)
        self.assertEqual(len(original), 2, original)
        marker = f"terminal-delivery-callback-{subtask_id}"
        self.assertIn(marker, before["metadata"]["labels"])
        self.assertEqual(original[-1]["status"], "COMPLETED", original)
        self.assertEqual(original[-1]["result"]["value"], answer)
        self.assertFalse(self._model_requests())

        with self._interrupt_handoff(task_id, after_pair=True):
            self._callback(
                task_id, subtask_id, "late callback payload", single=single, fail=True
            )
        prepared, saved_rows = self._snapshot(task_id)
        self.assertEqual(prepared["spec"]["currentStage"], 1, prepared)
        self.assertEqual(prepared["status"]["status"], "PENDING", prepared)
        self.assertEqual(len(saved_rows), 4, saved_rows)
        self.assertEqual(saved_rows[-1]["status"], "PENDING", saved_rows)
        self.assertFalse(self._model_requests())

        with self._block_pipeline_receiver(task_id, saved_rows[-1]["id"]):
            self._callback(
                task_id, subtask_id, "unaccepted callback", single=single, fail=True
            )
            running, pending_rows = self._snapshot(task_id)
            expected_status = "PENDING"
            self.assertEqual(running["status"]["status"], expected_status, running)
            self.assertEqual(pending_rows[-1]["status"], expected_status, pending_rows)
            self.assertIn(marker, running["metadata"]["labels"])
            self.assertIn("pipelinePendingHandoff", running["metadata"]["labels"])
            self.assertFalse(self._model_requests())

        assistant_id = saved_rows[-1]["id"]
        self._json(
            self.model.post(
                "/stream-rules",
                json={
                    "matchText": answer,
                    "responseContent": second_answer,
                    "holdDone": True,
                },
            )
        )
        lease_key = f"wegent:lock:pipeline-execution:{task_id}:{assistant_id}"
        with self._reject_terminal_write(task_id, assistant_id):
            self._callback(task_id, subtask_id, "late callback payload", single=single)
            self._wait_for(lambda: self.redis.get(f"chat:streaming:{assistant_id}"))
            self._wait_for(
                lambda: next(
                    (
                        r
                        for r in self._json(self.model.get("/stream-rules"))
                        if r["matchText"] == answer and r["pendingResponses"]
                    ),
                    None,
                )
            )
            inflight, _ = self._snapshot(task_id)
            intent = "pipelinePendingHandoff"
            self.assertIn(intent, inflight["metadata"]["labels"])
            self.assertEqual(inflight["status"]["status"], "RUNNING")
            assert_intermediate_frames(self, socket_messages, task_id, subtask_id)
            self.assertTrue(self.redis.exists(lease_key))
            release = self._json(
                self.model.post("/stream-rules/release", json={"matchText": answer})
            )
            self.assertEqual(release["released"], 1)
            # The original worker saw the terminal frame but its write failed.
            # Recovery must take ownership after the acknowledged worker exits.
            # The execution lease is a 30s Redis lock, so allow more than its TTL
            # before calling a slow handoff a failure.
            self._wait_for(lambda: not self.redis.exists(lease_key), timeout=40)
            interrupted, rows = self._snapshot(task_id)
            self.assertIn(intent, interrupted["metadata"]["labels"])
            self.assertEqual(rows[-1]["status"], "RUNNING")

        def completed() -> tuple[dict, list[dict]] | None:
            snapshot = self._snapshot(task_id)
            return (
                snapshot
                if snapshot[0]["status"]["status"] in {"COMPLETED", "FAILED"}
                else None
            )

        after, rows = self._wait_for(completed)
        self._wait_for(lambda: not self.redis.exists(lease_key), timeout=40)
        duplicate = self._callback(
            task_id, subtask_id, "duplicate callback payload", single=single
        )
        if not single:
            self.assertIn("1 skipped", duplicate["message"])
        self.assertEqual(after["status"]["status"], "COMPLETED", (after, rows))
        self.assertEqual(after["spec"]["currentStage"], 1, after)
        self.assertNotIn(marker, after["metadata"]["labels"])
        self.assertNotIn("pipelinePendingHandoff", after["metadata"]["labels"])
        self.assertEqual(rows[:2], original)
        self.assertEqual([r["id"] for r in rows], [r["id"] for r in saved_rows])
        self.assertEqual([r["role"] for r in rows], ["USER", "ASSISTANT"] * 2)
        self.assertEqual(rows[-1]["bot_ids"], [bot_ids[1]])
        self.assertEqual(rows[-1]["parent"], rows[-2]["message"])
        self.assertEqual(rows[-1]["result"]["value"], second_answer)
        captures = self._model_requests()
        self.assertEqual(len(captures), 2, captures)
        for capture in captures:
            self.assertIn(answer, json.dumps(capture))
            self.assertNotIn("late callback payload", json.dumps(capture))

    async def _send_chat_turns(
        self,
        team_id: int,
        prompts: list[str],
        *,
        task_id: int | None = None,
        is_group_chat: bool = False,
    ) -> list[dict]:
        client = socketio.AsyncClient(reconnection=False)
        await client.connect(
            str(self.api.base_url),
            auth={"token": self.token},
            namespaces=["/chat"],
            transports=["websocket"],
        )
        try:
            responses = []
            for prompt in prompts:
                payload = {
                    "team_id": team_id,
                    "message": prompt,
                    "task_type": "chat",
                }
                if is_group_chat:
                    payload["is_group_chat"] = True
                if task_id is not None:
                    payload["task_id"] = task_id
                result = await client.call(
                    "chat:send",
                    payload,
                    namespace="/chat",
                    timeout=15,
                )
                self.assertFalse(result.get("error"), result)
                responses.append(result)
            return responses
        finally:
            await client.disconnect()

    def test_rust_pipeline_retry_overrides_model_and_preserves_second_stage(
        self,
    ) -> None:
        assert_pipeline_retry(self)

    def test_rust_appends_a_chat_turn_to_an_owned_subscription_task(self) -> None:
        team_id, _ = self._create_team(pipeline=False)
        (initial,) = asyncio.run(
            self._send_chat_turns(team_id, ["Initial message"], is_group_chat=True)
        )
        task_id = initial["task_id"]
        with SessionLocal() as db:
            task = db.get(TaskResource, task_id)
            self.assertIsNotNone(task)
            task.is_active = TaskResource.STATE_SUBSCRIPTION
            db.commit()

        (continued,) = asyncio.run(
            self._send_chat_turns(
                team_id, ["Follow-up message"], task_id=task_id, is_group_chat=True
            )
        )

        self.assertEqual(continued["task_id"], task_id)
        _, rows = self._snapshot(task_id)
        self.assertEqual([row["role"] for row in rows], ["USER", "USER"])
        self.assertEqual(
            [row["id"] for row in rows],
            [initial["subtask_id"], continued["subtask_id"]],
        )
        with SessionLocal() as db:
            self.assertEqual(
                db.get(TaskResource, task_id).is_active, TaskResource.STATE_SUBSCRIPTION
            )

    def _wait_for_held_model_requests(self, count: int) -> None:
        self._wait_for(
            lambda: sum(
                rule["pendingResponses"]
                for rule in self._json(self.model.get("/stream-rules"))
            )
            == count
        )

    def test_rust_advances_when_all_eight_initial_chat_slots_are_busy(self) -> None:
        team_id, _ = self._create_team(pipeline=True)
        first, second = f"{self.marker}-first", f"{self.marker}-second"
        prompts = [f"{self.marker}-prompt-{index}" for index in range(8)]
        self._json(
            self.model.post(
                "/stream-rules",
                json={
                    "matchText": self.marker,
                    "responseContent": first,
                    "holdDone": True,
                },
            )
        )
        self._json(
            self.model.post(
                "/stream-rules",
                json={"matchText": first, "responseContent": second},
            )
        )
        turns = asyncio.run(self._send_chat_turns(team_id, prompts))
        task_ids = [turn["task_id"] for turn in turns]
        self.assertEqual(len(set(task_ids)), len(prompts))
        try:
            self._wait_for_held_model_requests(len(prompts))
            for task_id in task_ids:
                task, rows = self._snapshot(task_id)
                self.assertEqual(task["spec"].get("currentStage") or 0, 0)
                self.assertEqual(len(rows), 2)
        finally:
            self._json(
                self.model.post(
                    "/stream-rules/release", json={"matchText": self.marker}
                )
            )

        self._wait_for(
            lambda: all(
                self._snapshot(task_id)[0]["status"]["status"] == "COMPLETED"
                for task_id in task_ids
            )
        )
        for task_id in task_ids:
            task, rows = self._snapshot(task_id)
            self.assertEqual(task["spec"]["currentStage"], 1)
            self.assertEqual(len(rows), 4)
            self.assertEqual(rows[1]["result"]["value"], first)
            self.assertEqual(rows[-1]["result"]["value"], second)
        self.assertEqual(len(self._model_requests()), 2 * len(task_ids))

    def test_rust_replays_initial_terminal_event_after_writer_failure(self) -> None:
        team_id, _ = self._create_team(pipeline=False)
        answer = f"{self.marker}-answer"
        self._json(
            self.model.post(
                "/stream-rules",
                json={
                    "matchText": self.marker,
                    "responseContent": answer,
                    "holdDone": True,
                },
            )
        )
        (turn,) = asyncio.run(self._send_chat_turns(team_id, [self.marker]))
        task_id = turn["task_id"]
        self._wait_for_held_model_requests(1)
        assistant_id = self._snapshot(task_id)[1][-1]["id"]
        key = "{wegent:terminal-delivery:pending:rust}:events"
        with self._reject_terminal_write(task_id, assistant_id):
            self._json(
                self.model.post(
                    "/stream-rules/release", json={"matchText": self.marker}
                )
            )
            self._wait_for(
                lambda: (
                    self.redis.hexists(key, f"{task_id}:{assistant_id}")
                    and not self.redis.exists(
                        f"wegent:lock:terminal-delivery-callback-{assistant_id}"
                    )
                )
            )
            self.assertEqual(self._snapshot(task_id)[1][-1]["status"], "RUNNING")
        self._wait_for(
            lambda: self._snapshot(task_id)[0]["status"]["status"] == "COMPLETED"
        )
        self.assertEqual(self._snapshot(task_id)[1][-1]["result"]["value"], answer)
        self.assertEqual(len(self._model_requests()), 1)

    def test_batch_retries_after_rejected_redis_registration(self) -> None:
        team_id, bots = self._create_team(pipeline=True)
        task_id, subtask_id = self._seed_running_stage(team_id, bots[0])
        first, second = f"{self.marker}-first", f"{self.marker}-second"
        self._json(
            self.model.post(
                "/stream-rules", json={"matchText": first, "responseContent": second}
            )
        )
        member = f"{task_id}:{subtask_id}"
        queue = "wegent:terminal-delivery:pending:rust"
        before = self._snapshot(task_id)
        self.redis.execute_command("ACL", "SETUSER", "default", "-zadd")
        try:
            self._callback(task_id, subtask_id, first, single=False, fail=True)
            # Rust registers recovery before committing the terminal result.
            self.assertEqual(self._snapshot(task_id), before)
            self.assertIsNone(self.redis.zscore(queue, member))
            self.assertFalse(self._model_requests())
        finally:
            self.redis.execute_command("ACL", "SETUSER", "default", "+zadd")
        self._callback(task_id, subtask_id, first, single=False)
        self._wait_for(
            lambda: self._snapshot(task_id)[0]["status"]["status"] == "COMPLETED"
        )
        task, rows = self._snapshot(task_id)
        self.assertEqual(task["spec"]["currentStage"], 1)
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[-1]["result"]["value"], second)
        self.assertEqual(len(self._model_requests()), 1)

    def test_batch_replays_committed_result_after_redis_publish_failure(self) -> None:
        team_id, bots = self._create_team(pipeline=False)
        task_id, subtask_id = self._seed_running_stage(team_id, bots[0])
        result = f"{self.marker}-committed"
        subscriber = self.redis.pubsub()
        self.addCleanup(subscriber.close)
        subscriber.subscribe(f"callback:channel:{subtask_id}")
        self._wait_for(lambda: subscriber.get_message(timeout=0.1))
        with self._reject_redis_publish():
            self._callback(task_id, subtask_id, result, single=False, fail=True)
            self.assertEqual(self._snapshot(task_id)[1][-1]["status"], "COMPLETED")

        self._callback(task_id, subtask_id, "duplicate result", single=False)

        def terminal_event() -> dict | None:
            message = subscriber.get_message(timeout=0.1)
            if message and message["type"] == "message":
                return json.loads(message["data"])
            return None

        event = self._wait_for(terminal_event)
        self.assertEqual(event["type"], "done")
        self.assertEqual(event["result"]["value"], result)
        self._callback(task_id, subtask_id, "second duplicate", single=False)
        self.assertIsNone(subscriber.get_message(timeout=0.25))

    def test_rust_retries_post_commit_redis_publish(self) -> None:
        team_id, bots = self._create_team(pipeline=True)
        task_id, parent_id = self._seed_running_stage(team_id, bots[0])
        first, second = f"{self.marker}-first", f"{self.marker}-second"
        self._json(
            self.model.post(
                "/stream-rules",
                json={"matchText": first, "responseContent": second, "holdDone": True},
            )
        )
        self._callback(task_id, parent_id, first, single=True)
        assistant_id = self._snapshot(task_id)[1][-1]["id"]
        marker = f"terminal-delivery-callback-{assistant_id}"
        subscription = self.redis.pubsub()
        self.addCleanup(subscription.close)
        subscription.subscribe(f"callback:channel:{assistant_id}", "socketio")
        for _ in range(2):
            self._wait_for(lambda: subscription.get_message(timeout=0.1))
        self._wait_for(
            lambda: any(
                rule["pendingResponses"]
                for rule in self._json(self.model.get("/stream-rules"))
            )
        )
        # Exercise the real Redis Lua publication failure after the MySQL commit.
        with self._reject_redis_publish():
            self._json(
                self.model.post("/stream-rules/release", json={"matchText": first})
            )
            self._wait_for(
                lambda: self._snapshot(task_id)[1][-1]["status"] == "COMPLETED"
                and not self.redis.exists(f"wegent:lock:{marker}")
            )
            task, rows = self._snapshot(task_id)
            self.assertIn(marker, task["metadata"]["labels"])
            self.assertEqual(rows[-1]["result"]["value"], second)
            self.assertFalse(
                self.redis.exists(
                    f"wegent:terminal-delivery:{task_id}:{assistant_id}:result"
                )
            )

        assert_recovered_terminal_frames(
            self, subscription, task_id, assistant_id, marker, second
        )

    @contextmanager
    def _reject_terminal_write(self, task_id: int, subtask_id: int) -> Iterator[None]:
        name = f"{self.marker.replace('-', '_')}_terminal"
        with SessionLocal() as lock:
            self.assertEqual(
                lock.scalar(text("SELECT GET_LOCK(:name, 0)"), {"name": name}), 1
            )
            try:
                with SessionLocal() as db:
                    db.execute(
                        text(
                            f"""
                CREATE TRIGGER {name} BEFORE UPDATE ON subtasks
                FOR EACH ROW BEGIN
                    IF NEW.task_id = {task_id:d} AND NEW.id = {subtask_id:d}
                       AND NEW.status IN ('COMPLETED','FAILED','CANCELLED')
                       AND IS_USED_LOCK('{name}') IS NOT NULL THEN
                        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'E2E terminal write rejected';
                    END IF;
                END
            """
                        )
                    )
                    db.commit()
                self.addCleanup(self._drop_terminal_write_trigger, name)
                yield
            finally:
                # Disable the fault without waiting for table metadata locks.
                # Remove the trigger after the recovery assertions finish.
                self.assertEqual(
                    lock.scalar(text("SELECT RELEASE_LOCK(:name)"), {"name": name}), 1
                )

    def _drop_terminal_write_trigger(self, name: str) -> None:
        with SessionLocal() as db:
            previous_timeout = db.scalar(text("SELECT @@SESSION.lock_wait_timeout"))
            try:
                db.execute(text("SET SESSION lock_wait_timeout = 5"))
                db.execute(text(f"DROP TRIGGER IF EXISTS {name}"))
            finally:
                # Restore the setting before commit or rollback returns the
                # connection to the pool, including after a metadata timeout.
                db.execute(
                    text("SET SESSION lock_wait_timeout = :timeout"),
                    {"timeout": previous_timeout},
                )
            db.commit()

    def test_cancel_endpoint_settles_active_sse_with_partial_content(self) -> None:
        self._cancel_active_stream(terminal_arrives_first=False)

    def test_sse_terminal_frame_uses_cancellation_already_committed_in_mysql(
        self,
    ) -> None:
        self._cancel_active_stream(terminal_arrives_first=True)

    def test_sse_error_uses_cancellation_already_committed_in_mysql(self) -> None:
        self._cancel_active_stream(
            terminal_arrives_first=True,
            upstream_error="model failure after partial output",
        )

    def _cancel_active_stream(
        self, *, terminal_arrives_first: bool, upstream_error: str | None = None
    ) -> None:
        self._create_team(pipeline=False)
        partial = f"{self.marker}-partial"
        self._json(
            self.model.post(
                "/stream-rules",
                json={
                    "matchText": self.marker,
                    "responseContent": partial,
                    "holdDone": True,
                    "terminalError": upstream_error,
                },
            )
        )
        delta = threading.Event()
        frames: list[dict] = []

        def read_stream() -> None:
            with self.api.stream(
                "POST",
                "/api/v1/responses",
                json={
                    "model": f"default#{self.marker}",
                    "input": self.marker,
                    "stream": True,
                },
            ) as stream:
                if stream.status_code != 200:
                    self.fail(stream.read().decode())
                for line in stream.iter_lines():
                    if line.startswith("data: {"):
                        event = json.loads(line[6:])
                        frames.append(event)
                        if event["type"] == "response.output_text.delta":
                            delta.set()

        with ThreadPoolExecutor(max_workers=2) as executor:
            stream = executor.submit(read_stream)
            if not delta.wait(timeout=15):
                stream.result(timeout=15)
                self.fail(f"No SSE delta received: {frames}")
            response_id = next(
                event["response"]["id"]
                for event in frames
                if event["type"] == "response.created"
            )
            task_id = int(response_id.removeprefix("resp_"))
            task, rows = self._snapshot(task_id)
            self.assertEqual(task["status"]["status"], "RUNNING", task)
            self.assertEqual(rows[-1]["status"], "RUNNING", rows)
            subtask_id = rows[-1]["id"]
            self._wait_for(lambda: self.redis.get(f"chat:streaming:{subtask_id}"))
            if terminal_arrives_first:
                self._finish_upstream_during_cancel(
                    stream, response_id, task_id, subtask_id
                )
            else:
                cancelled = self._json(
                    self.api.post(f"/api/v1/responses/{response_id}/cancel")
                )
                self.assertEqual(cancelled["status"], "completed", cancelled)
                stream.result(timeout=6)

        terminal = [
            frame
            for frame in frames
            if frame["type"] in {"response.completed", "response.failed"}
        ]
        self.assertEqual(
            [frame["type"] for frame in terminal], ["response.completed"], frames
        )
        self.assertEqual(terminal[0]["response"]["status"], "completed")
        after, rows = self._snapshot(task_id)
        self.assertEqual(after["status"]["status"], "COMPLETED")
        self.assertEqual(rows[-1]["status"], "COMPLETED")
        self.assertEqual(rows[-1]["result"]["value"], partial)
        self.assertIsNone(self.redis.get(f"chat:cancel:{subtask_id}"))

    def _finish_upstream_during_cancel(
        self, stream: Future[None], response_id: str, task_id: int, subtask_id: int
    ) -> None:
        # The model gate and a MySQL advisory lock put the terminal frame in
        # flight while the cancel endpoint owns the task and subtask row locks.
        # Rust must then render the winning committed result even though its
        # terminal handler began before the Redis cancellation flag was set.
        lock_name = self.marker
        trigger = f"{self.marker.replace('-', '_')}_cancel"
        with SessionLocal() as ddl:
            ddl.execute(
                text(
                    f"""
                    CREATE TRIGGER {trigger} BEFORE UPDATE ON subtasks
                    FOR EACH ROW BEGIN
                        IF NEW.id = {subtask_id:d} AND NEW.status = 'COMPLETED'
                           AND NEW.progress = 100 THEN
                            IF GET_LOCK('{lock_name}', 10) = 1 THEN
                                DO RELEASE_LOCK('{lock_name}');
                            END IF;
                        END IF;
                    END
                    """
                )
            )
            ddl.commit()
        try:
            with ThreadPoolExecutor(max_workers=1) as executor, SessionLocal() as lock:
                self.assertEqual(
                    lock.scalar(text("SELECT GET_LOCK(:name, 0)"), {"name": lock_name}),
                    1,
                )
                try:
                    cancel = executor.submit(
                        self.api.post, f"/api/v1/responses/{response_id}/cancel"
                    )
                    self._wait_for(lambda: self._cancel_is_waiting(lock_name))
                    released = self._json(
                        self.model.post(
                            "/stream-rules/release", json={"matchText": self.marker}
                        )
                    )
                    self.assertEqual(released["released"], 1)
                    self._wait_for(lambda: self._terminal_is_waiting(task_id))
                finally:
                    lock.execute(
                        text("SELECT RELEASE_LOCK(:name)"), {"name": lock_name}
                    )
                cancelled = self._json(cancel.result(timeout=5))
            self.assertEqual(cancelled["status"], "completed", cancelled)
            stream.result(timeout=6)
        finally:
            with SessionLocal() as ddl:
                ddl.execute(text(f"DROP TRIGGER {trigger}"))
                ddl.commit()

    def _cancel_is_waiting(self, lock_name: str) -> bool:
        return cancel_is_waiting(lock_name)

    def _terminal_is_waiting(self, task_id: int) -> bool:
        return terminal_is_waiting(task_id)

    def test_cancel_intent_protocol_uses_atomic_redis_lifecycle(self) -> None:
        assert_cancel_intent_protocol(self)


if __name__ == "__main__":
    state = dict(
        line.split("=", 1)
        for line in Path(os.environ["WEGENT_HYBRID_STATE_FILE"])
        .read_text()
        .splitlines()
    )
    for process in ("rust", "python"):
        os.kill(int(state[process]), 0)
    faulthandler.dump_traceback_later(120, repeat=True)
    try:
        unittest.main(verbosity=2)
    finally:
        faulthandler.cancel_dump_traceback_later()
