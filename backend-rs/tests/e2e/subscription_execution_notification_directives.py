# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Execute real subscriptions through supported shells and verify notifications.

Only the model provider and outward DingTalk OpenAPI are replaced by local
recording servers. Subscription creation, Celery execution, model-driven task
completion, persistence, directive parsing, DingTalk delivery and webhooks all
run through product services and the running CI infrastructure.
"""

from __future__ import annotations

import argparse
import json
import os
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
from redis import Redis
from sqlalchemy import text as sql

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.kind import Kind
from app.models.subscription import BackgroundExecution
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.task import TaskResource
from app.models.user import User
from shared.utils.crypto import encrypt_sensitive_data

COMMAND = "uv run --no-sync python ../backend-rs/tests/e2e/subscription_execution_notification_directives.py"


class _DingTalkStub(BaseHTTPRequestHandler):
    """Record DingTalk calls; optionally fail the group create request."""

    requests: list[dict[str, Any]] = []
    fail_group = False

    def log_message(self, *_args) -> None:
        return

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length)
        body = json.loads(raw or b"{}")
        type(self).requests.append({"path": self.path, "payload": body})
        if self.path == "/v1.0/oauth2/accessToken":
            result = {"accessToken": "e2e-token", "expireIn": 7200}
        elif self.path == "/v1.0/card/instances/createAndDeliver":
            group = body["openSpaceId"].startswith("dtv1.card//IM_GROUP.")
            if group and type(self).fail_group:
                type(self).requests[-1]["forced_failure"] = True
                self.send_response(500)
                self.end_headers()
                return
            result = {"success": True, "result": {"outTrackId": body["outTrackId"]}}
        else:
            result = {"success": True}
        payload = json.dumps(result).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_PUT(self) -> None:
        self.send_response(200)
        self.end_headers()


def _cards(entries: list[dict], space: str) -> list[dict]:
    return [
        entry["payload"]
        for entry in entries
        if entry["path"] == "/v1.0/card/instances/createAndDeliver"
        and not entry.get("forced_failure")
        and entry["payload"]["openSpaceId"].startswith(f"dtv1.card//{space}.")
    ]


class SubscriptionExecutionFixture(unittest.TestCase):
    """Real subscription execution through model and notification services."""

    @classmethod
    def setUpClass(cls) -> None:
        base_url = os.environ["E2E_API_URL"].rstrip("/")
        cls.client = httpx.Client(base_url=base_url, timeout=30, trust_env=False)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _DingTalkStub)
        cls.stub_url = f"http://127.0.0.1:{cls.server.server_address[1]}"
        import threading

        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        response = cls.client.post(
            "/api/auth/admin-password/setup",
            json={"password": os.environ["E2E_BOOTSTRAP_ADMIN_PASSWORD"]},
        )
        if response.status_code not in (200, 201, 409):
            raise AssertionError(response.text)
        login = cls.client.post(
            "/api/auth/login",
            json={
                "user_name": "admin",
                "password": os.environ["E2E_BOOTSTRAP_ADMIN_PASSWORD"],
            },
        )
        login.raise_for_status()
        cls.client.headers["Authorization"] = f"Bearer {login.json()['access_token']}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client.close()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self) -> None:
        self.suffix = uuid.uuid4().hex
        _DingTalkStub.requests = []
        _DingTalkStub.fail_group = False
        self.created: list[tuple[str, Any]] = []
        self.addCleanup(self._cleanup)

    def _api(self, method: str, path: str, expected=(200,), **kwargs) -> Any:
        response = self.client.request(method, path, **kwargs)
        if response.status_code not in expected:
            self.fail(f"{method} {path}: {response.status_code} {response.text}")
        return response

    def _create_shell_resources(
        self, shell_type: str, *, coordinate: bool = False
    ) -> dict[str, Any]:
        suffix = self.suffix
        model_name = f"e2e-model-{suffix}"
        bot_name = f"e2e-bot-{suffix}"
        team_name = f"e2e-team-{suffix}"
        model = {
            "kind": "Model",
            "metadata": {"name": model_name, "namespace": "default"},
            "spec": {
                "modelConfig": {
                    "env": {
                        "model": "openai" if shell_type == "Chat" else "claude",
                        "model_id": "mock-e2e-model",
                        "small_model": "mock-e2e-small-model",
                        "api_key": "mock-api-key",
                        "base_url": (
                            f"{os.environ['E2E_CLAUDE_MODEL_SERVER_URL'].rstrip('/')}/v1"
                            if coordinate
                            else "http://localhost:9999/v1"
                        ),
                    }
                }
            },
        }
        self._api(
            "POST",
            "/api/v1/namespaces/default/models",
            json=model,
            expected=(200, 201),
        )
        self.created.append(("model", model_name))

        if shell_type != "Chat":
            shell_name = f"e2e-shell-{suffix}"
            image = os.environ.get(
                "E2E_EXECUTOR_IMAGE", "wegent/e2e-claudecode-executor:latest"
            )
            self._api(
                "POST",
                "/api/shells",
                json={
                    "name": shell_name,
                    "displayName": "E2E ClaudeCode",
                    "baseShellRef": "ClaudeCode",
                    "baseImage": image,
                },
                expected=(200, 201),
            )
            self.created.append(("shell", shell_name))
        else:
            shell_name = "Chat"

        bot = self._api(
            "POST",
            "/api/bots",
            json={
                "name": bot_name,
                "shell_name": shell_name,
                "namespace": "default",
                "agent_config": {"bind_model": model_name, "bind_model_type": "user"},
                "system_prompt": (
                    "Submit the business report only through StructuredOutput."
                    if coordinate
                    else "Answer the user directly without tools."
                ),
                **({"capability_mode": "manual"} if coordinate else {}),
                "is_active": True,
            },
            expected=(201,),
        ).json()
        self.created.append(("bot", bot["id"]))
        members = [
            {
                "bot_id": bot["id"],
                "bot_prompt": "",
                "role": "leader" if coordinate else "worker",
            }
        ]
        if coordinate:
            member = self._api(
                "POST",
                "/api/bots",
                json={
                    "name": f"{bot_name}-member",
                    "shell_name": shell_name,
                    "namespace": "default",
                    "agent_config": {
                        "bind_model": model_name,
                        "bind_model_type": "user",
                    },
                    "capability_mode": "manual",
                    "mcp_servers": {
                        "invalid/member": {
                            "url": "https://fixture.invalid/mcp",
                        }
                    },
                    "is_active": True,
                },
                expected=(201,),
            ).json()
            self.created.append(("bot", member["id"]))
            members.append({"bot_id": member["id"], "bot_prompt": "", "role": "worker"})
        team = self._api(
            "POST",
            "/api/teams",
            json={
                "name": team_name,
                "namespace": "default",
                "description": "E2E subscription directives",
                "bots": members,
                **({"workflow": {"mode": "coordinate"}} if coordinate else {}),
                "bind_mode": ["chat"],
                "requires_workspace": False,
                "is_active": True,
            },
            expected=(201,),
        ).json()
        self.created.append(("team", team_name))
        return team

    def _create_messager_channel(self) -> int:
        suffix = self.suffix
        channel = Kind(
            user_id=0,
            kind="Messager",
            name=f"e2e-channel-{suffix}",
            namespace="default",
            is_active=True,
            json={
                "kind": "Messager",
                "metadata": {"name": f"e2e-channel-{suffix}", "namespace": "default"},
                "spec": {
                    "channelType": "dingtalk",
                    "isEnabled": False,
                    "config": {
                        "client_id": "e2e-client",
                        "client_secret": encrypt_sensitive_data("e2e-secret"),
                        "card_template_id": "e2e-template",
                        "api_base_url": self.stub_url,
                    },
                },
            },
        )
        with SessionLocal() as db:
            db.add(channel)
            db.commit()
            channel_id = channel.id
        self.created.append(("messager", channel_id))
        return channel.id

    def _create_subscription(
        self,
        prompt: str,
        team: dict[str, Any],
        channel_id: int | None,
        *,
        preserve_history: bool = False,
        history_message_count: int = 10,
        device_id: str | None = None,
        managed: bool = False,
    ) -> int:
        suffix = self.suffix
        execution_target = {"type": "managed", "device_id": None}
        if self.shell_type != "Chat" and not managed:
            execution_target = {
                "type": "local",
                "device_id": device_id
                or os.environ.get("E2E_DEVICE_ID", "e2e-platform-device-1"),
            }
        self._api(
            "POST",
            "/api/subscriptions",
            json={
                "display_name": f"E2E directives {suffix}",
                "task_type": "collection",
                "trigger_type": "cron",
                "trigger_config": {
                    "expression": "0 0 * * *",
                    "timezone": "UTC",
                },
                "team_id": team["id"],
                "model_ref": {"name": f"e2e-model-{suffix}", "namespace": "default"},
                "force_override_bot_model": True,
                "prompt_template": prompt,
                "enabled": True,
                "execution_target": execution_target,
                "preserve_history": preserve_history,
                "history_message_count": history_message_count,
                "notification_webhooks": (
                    [
                        {
                            "type": "custom",
                            "url": f"{self.stub_url}/webhook/{suffix}",
                            "enabled": True,
                        }
                    ]
                    if channel_id is not None
                    else []
                ),
            },
            expected=(201,),
        )
        response = self.client.get("/api/subscriptions")
        response.raise_for_status()
        subscription = next(
            item
            for item in response.json()["items"]
            if item["display_name"] == f"E2E directives {suffix}"
        )
        subscription_id = subscription["id"]
        self.created.append(("subscription", subscription_id))
        if channel_id is None:
            return subscription_id
        self._api(
            "PUT",
            f"/api/subscriptions/{subscription_id}/developer/notification-settings",
            json={
                "notification_level": "notify",
                "notification_channel_ids": [channel_id],
                "channel_binding_configs": [
                    {
                        "channel_id": channel_id,
                        "bind_private": True,
                        "bind_group": True,
                        "group_conversation_id": f"cid-e2e-{suffix}",
                        "group_name": "E2E group",
                    }
                ],
                "expected_channel_binding_revision": 0,
            },
        )
        with SessionLocal() as db:
            user = db.query(User).filter(User.user_name == "admin").first()
            preferences = json.loads(user.preferences)
            preferences.setdefault("im_channels", {})[str(channel_id)] = {
                "channel_type": "dingtalk",
                "sender_id": "900101",
                "sender_staff_id": "900101",
            }
            user.preferences = json.dumps(preferences)
            db.commit()
        return subscription_id

    def _configure_model_response(self, prompt: str) -> None:
        response = "测试，现在时间：12:00:00"
        if "【静默】" in prompt and "【@列表" in prompt:
            response += "\n【静默】【@列表：900101】"
        elif "【静默】" in prompt:
            response += "\n【静默】"
        elif "【@列表" in prompt:
            response += "\n【@列表：900101】"
        self.client.post(
            "http://localhost:9999/stream-rules",
            json={
                "matchText": "测试，现在时间",
                "responseContent": response,
                "chunkDelayMs": 0,
                "doneDelayMs": 0,
            },
        )

    def _cleanup(self) -> None:
        for kind, identifier in reversed(self.created):
            try:
                if kind == "subscription":
                    with SessionLocal() as db:
                        db.execute(
                            sql(
                                "DELETE FROM subscription_follows WHERE subscription_id = :id"
                            ),
                            {"id": identifier},
                        )
                        db.query(BackgroundExecution).filter(
                            BackgroundExecution.subscription_id == identifier
                        ).delete(synchronize_session=False)
                        db.query(Kind).filter(Kind.id == identifier).delete(
                            synchronize_session=False
                        )
                        db.commit()
                elif kind == "messager":
                    with SessionLocal() as db:
                        user = db.query(User).filter(User.user_name == "admin").one()
                        preferences = json.loads(user.preferences)
                        channels = preferences.get("im_channels", {})
                        if channels.pop(str(identifier), None) is not None:
                            if not channels:
                                del preferences["im_channels"]
                            user.preferences = json.dumps(preferences)
                        db.query(Kind).filter(Kind.id == identifier).delete()
                        db.commit()
                elif kind == "task":
                    with SessionLocal() as db:
                        subtask_ids = db.query(Subtask.id).filter(
                            Subtask.task_id == identifier
                        )
                        db.query(SubtaskContext).filter(
                            SubtaskContext.subtask_id.in_(subtask_ids)
                        ).delete(synchronize_session=False)
                        db.query(Subtask).filter(Subtask.task_id == identifier).delete(
                            synchronize_session=False
                        )
                        db.query(TaskResource).filter(
                            TaskResource.id == identifier
                        ).delete(synchronize_session=False)
                        db.commit()
                    with Redis.from_url(settings.REDIS_URL) as redis:
                        redis.delete(f"chat:history:{identifier}")
                else:
                    path = {
                        "model": f"/api/v1/namespaces/default/models/{identifier}",
                        "bot": f"/api/bots/{identifier}",
                        "shell": f"/api/shells/{identifier}",
                        "team": f"/api/v1/namespaces/default/teams/{identifier}",
                    }[kind]
                    self.client.delete(path)
            except Exception:
                pass

    def _wait_execution(self, subscription_id: int, execution_id: int) -> dict:
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            with SessionLocal() as db:
                execution = db.get(BackgroundExecution, execution_id)
                state = {
                    "status": execution.status,
                    "summary": execution.result_summary,
                    "error": execution.error_message,
                    "task_id": execution.task_id,
                }
            state["requests"] = _DingTalkStub.requests
            if state["status"] in (
                "COMPLETED",
                "FAILED",
                "CANCELLED",
                "COMPLETED_SILENT",
            ):
                return state
            time.sleep(0.25)
        self.fail(f"execution {execution_id} did not finish: {state}")

    def _wait_private_card(self, execution: dict) -> dict:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            execution["requests"] = list(_DingTalkStub.requests)
            if _cards(execution["requests"], "IM_ROBOT"):
                return execution
            time.sleep(0.1)
        self.fail("private notification was not delivered")

    def _wait_no_group_card(self, execution: dict) -> dict:
        # Give asynchronous group delivery time to finish before asserting absence.
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            execution["requests"] = list(_DingTalkStub.requests)
            self.assertEqual(_cards(execution["requests"], "IM_GROUP"), [])
            time.sleep(0.1)
        return execution

    def _wait_group_card(self, execution: dict) -> dict:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            execution["requests"] = list(_DingTalkStub.requests)
            if _cards(execution["requests"], "IM_GROUP"):
                return execution
            time.sleep(0.1)
        self.fail("group notification was not delivered")

    def _wait_webhook(self, execution: dict) -> list[dict]:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            requests = list(_DingTalkStub.requests)
            execution["requests"] = requests
            hooks = [
                entry
                for entry in requests
                if entry["path"] == f"/webhook/{self.suffix}"
            ]
            if hooks:
                return hooks
            time.sleep(0.1)
        self.fail("custom webhook was not delivered")

    def _execute(self, prompt: str, shell_type: str) -> dict:
        self.shell_type = shell_type
        self._configure_model_response(prompt)
        team = self._create_shell_resources(shell_type)
        channel_id = self._create_messager_channel()
        subscription_id = self._create_subscription(prompt, team, channel_id)
        execution = self._api(
            "POST", f"/api/subscriptions/{subscription_id}/trigger"
        ).json()
        execution = self._wait_execution(subscription_id, execution["id"])
        self._wait_private_card(execution)
        return execution


class SubscriptionExecutionNotificationDirectives(SubscriptionExecutionFixture):
    def test_chat_real_execution(self) -> None:
        result = self._execute("只输出：测试，现在时间：{{time}}", "Chat")
        self._wait_group_card(result)
        self.assertEqual(result["status"], "COMPLETED")
        self.assertTrue(result["summary"])
        group = _cards(result["requests"], "IM_GROUP")
        self.assertEqual(len(group), 1)
        self.assertNotIn("【", group[0]["cardData"]["cardParamMap"]["content"])

        hooks = self._wait_webhook(result)
        self.assertEqual(len(hooks), 1)
        self.assertIn("测试，现在时间", hooks[0]["payload"]["content"])

    def test_subscription_history_window_survives_real_execution(self) -> None:
        """Assert DB-backed cache rebuilding and actual model history agree."""
        self.shell_type = "Chat"
        prompt = f"subscription-window-{self.suffix}: answer directly without tools"
        model_url = "http://localhost:9999"
        response = self.client.post(
            f"{model_url}/stream-rules",
            json={
                "matchText": prompt,
                "responseContent": "window-complete",
                "chunkDelayMs": 0,
                "doneDelayMs": 0,
            },
        )
        response.raise_for_status()
        team = self._create_shell_resources("Chat")
        subscription_id = self._create_subscription(
            prompt, team, None, preserve_history=True, history_message_count=20
        )
        first = self._api(
            "POST", f"/api/subscriptions/{subscription_id}/trigger"
        ).json()
        self.assertEqual(
            self._wait_execution(subscription_id, first["id"])["status"], "COMPLETED"
        )
        with SessionLocal() as db:
            execution = db.get(BackgroundExecution, first["id"])
            task_id = execution.task_id
            task = db.get(TaskResource, task_id)
            task_owner_id = task.user_id
            client_origin = task.client_origin
            self.created.append(("task", task_id))
            next_message_id = (
                db.query(Subtask.message_id)
                .filter(Subtask.task_id == task_id)
                .order_by(Subtask.message_id.desc())
                .first()[0]
                + 1
            )
            seeded_content = []
            for offset in range(24):
                role = SubtaskRole.USER if offset % 2 == 0 else SubtaskRole.ASSISTANT
                content = f"history-window-{self.suffix}-{offset:02d}"
                seeded_content.append(content)
                db.add(
                    Subtask(
                        user_id=task.user_id,
                        task_id=task_id,
                        team_id=team["id"],
                        title=content,
                        bot_ids=[],
                        role=role,
                        status=SubtaskStatus.COMPLETED,
                        progress=100,
                        message_id=next_message_id + offset,
                        parent_id=next_message_id + offset - 1,
                        prompt=content if role == SubtaskRole.USER else None,
                        result=(
                            {"value": content}
                            if role == SubtaskRole.ASSISTANT
                            else None
                        ),
                    )
                )
            db.commit()

        fork_id = self._api(
            "POST",
            f"/api/tasks/{task_id}/fork",
            params={"client_origin": client_origin},
            json={"target": {"type": "managed"}},
        ).json()["task_id"]
        self.created.append(("task", fork_id))
        with SessionLocal() as db:
            workspace = (
                db.query(TaskResource)
                .filter(
                    TaskResource.kind == "Workspace",
                    TaskResource.name == f"workspace-{fork_id}",
                    TaskResource.namespace == "default",
                    TaskResource.user_id == task_owner_id,
                )
                .one()
            )
            self.created.append(("task", workspace.id))

        # Subsequent source turns must not replace eligible inherited history.
        for target_task_id, window in ((task_id, 20), (task_id, 0), (fork_id, 20)):
            with self.subTest(task_id=target_task_id, history_message_count=window):
                self._api(
                    "PUT",
                    f"/api/subscriptions/{subscription_id}",
                    json={"history_message_count": window},
                )
                with SessionLocal() as db:
                    subscription = db.get(Kind, subscription_id)
                    subscription.json = {
                        **subscription.json,
                        "_internal": {
                            **subscription.json.get("_internal", {}),
                            "bound_task_id": target_task_id,
                        },
                    }
                    db.commit()
                with Redis.from_url(settings.REDIS_URL) as redis:
                    self.assertTrue(redis.ping())
                    redis.delete(f"chat:history:{target_task_id}")
                before = self.client.get(f"{model_url}/captured-requests")
                before.raise_for_status()
                start_index = len(before.json())
                triggered = self._api(
                    "POST", f"/api/subscriptions/{subscription_id}/trigger"
                ).json()
                state = self._wait_execution(subscription_id, triggered["id"])
                self.assertEqual(state["status"], "COMPLETED", state)
                with SessionLocal() as db:
                    execution = db.get(BackgroundExecution, triggered["id"])
                    self.assertEqual(execution.task_id, target_task_id)
                captured = self.client.get(f"{model_url}/captured-requests")
                captured.raise_for_status()
                model_messages = [
                    request["body"]["messages"]
                    for request in captured.json()[start_index:]
                    if request["url"].endswith("/chat/completions")
                    and prompt in json.dumps(request["body"], ensure_ascii=False)
                ]
                self.assertTrue(
                    model_messages, "No subscription model request captured"
                )
                expected = seeded_content[-20:] if window else []
                for messages in model_messages:
                    actual = [
                        message["content"]
                        for message in messages
                        if message["content"] in seeded_content
                    ]
                    self.assertEqual(actual, expected)
                with Redis.from_url(settings.REDIS_URL) as redis:
                    raw = redis.get(f"chat:history:{target_task_id}")
                    cache = json.loads(raw) if raw else []
                cached_seed = [
                    message["content"]
                    for message in cache
                    if message["content"] in seeded_content
                ]
                self.assertEqual(cached_seed, expected)

        self._assert_package_history_payload_window(task_id, fork_id, seeded_content[1])
        self._assert_package_global_fork_window(fork_id, team["id"], seeded_content[1])

    def _assert_package_global_fork_window(
        self, fork_id: int, team_id: int, summary: str
    ) -> None:
        """A populated fork must not hydrate a separate payload window per node."""
        from sqlalchemy import event

        from app.db.session import engine
        from chat_shell.history.loader import _load_history_from_db_sync

        with SessionLocal() as db:
            task = db.get(TaskResource, fork_id)
            start = (
                db.query(Subtask.message_id)
                .filter(Subtask.task_id == fork_id)
                .order_by(Subtask.message_id.desc())
                .first()[0]
                + 1
            )
            contents = [
                f"global-fork-window-{self.suffix}-{index}" for index in range(24)
            ]
            for index, content in enumerate(contents):
                db.add(
                    Subtask(
                        user_id=task.user_id,
                        task_id=fork_id,
                        team_id=team_id,
                        title=content,
                        bot_ids=[],
                        role=SubtaskRole.ASSISTANT,
                        status=SubtaskStatus.COMPLETED,
                        progress=100,
                        message_id=start + index,
                        parent_id=start + index - 1,
                        result={"value": content},
                    )
                )
            db.commit()
        payload_rows = []

        def capture(_conn, cursor, statement, _parameters, _context, _many):
            projection = statement.split("FROM", 1)[0]
            if statement.lstrip().upper().startswith("SELECT") and (
                "subtasks" in statement and ".result" in projection
            ):
                payload_rows.append(cursor.rowcount)

        event.listen(engine, "after_cursor_execute", capture)
        try:
            messages = _load_history_from_db_sync(
                fork_id, False, limit=20, from_latest_compaction=True
            )
        finally:
            event.remove(engine, "after_cursor_execute", capture)
        self.assertEqual(messages[0]["content"], summary)
        self.assertEqual(
            [message["content"] for message in messages[1:]], contents[-19:]
        )
        self.assertTrue(payload_rows, "No actual fork payload load captured")
        self.assertTrue(all(count >= 0 for count in payload_rows))
        self.assertLessEqual(sum(payload_rows), 20)

    def _assert_package_history_payload_window(
        self, task_id: int, fork_id: int, summary: str
    ) -> None:
        """Exercise the real package loader and inspect actual MySQL row counts."""
        from sqlalchemy import event

        from app.db.session import engine
        from chat_shell.history.loader import _load_history_from_db_sync

        with SessionLocal() as db:
            checkpoint = (
                db.query(Subtask)
                .filter(
                    Subtask.task_id == task_id,
                    Subtask.role == SubtaskRole.ASSISTANT,
                    Subtask.result["value"].as_string() == summary,
                )
                .one()
            )
            checkpoint.result = {
                "messages_chain": [
                    {
                        "role": "user",
                        "content": summary,
                        "additional_kwargs": {"summary_compacted": True},
                    }
                ]
            }
            db.commit()
        for target in [task_id, fork_id]:
            payload_reads = []

            def capture(_conn, cursor, statement, _parameters, _context, _many):
                projection = statement.split("FROM", 1)[0]
                if statement.lstrip().upper().startswith("SELECT") and (
                    "subtasks" in statement and ".result" in projection
                ):
                    payload_reads.append((statement, cursor.rowcount))

            event.listen(engine, "after_cursor_execute", capture)
            try:
                messages = _load_history_from_db_sync(
                    target, False, limit=20, from_latest_compaction=True
                )
            finally:
                event.remove(engine, "after_cursor_execute", capture)
            self.assertEqual(messages[0]["content"], summary)
            self.assertTrue(payload_reads, "No actual package payload read captured")
            self.assertTrue(all(0 <= count <= 20 for _, count in payload_reads))
            self.assertLessEqual(
                sum(count for _, count in payload_reads),
                20 if target == task_id else 40,
            )
            self.assertTrue(all("ORDER BY" not in sql for sql, _ in payload_reads))

    def test_silent_real_execution_keeps_private(self) -> None:
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，最后一行【静默】", "Chat"
        )
        self.assertEqual(result["status"], "COMPLETED")
        self._wait_no_group_card(result)
        private = _cards(result["requests"], "IM_ROBOT")
        self.assertEqual(len(private), 1)
        self.assertNotIn("静默", private[0]["cardData"]["cardParamMap"]["content"])
        hooks = self._wait_webhook(result)
        self.assertNotIn("静默", hooks[0]["payload"]["content"])

    def test_mention_real_execution(self) -> None:
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，最后一行【@列表：900101】",
            "Chat",
        )
        self._wait_group_card(result)
        self.assertEqual(result["status"], "COMPLETED")
        group = _cards(result["requests"], "IM_GROUP")
        self.assertEqual(len(group), 1)
        self.assertIn("900101", group[0]["imGroupOpenDeliverModel"]["atUserIds"])
        self.assertNotIn("【", group[0]["cardData"]["cardParamMap"]["content"])
        self.assertTrue(group[0]["imGroupOpenDeliverModel"].get("atUserIds"))

    def test_silence_wins_over_mention_real_execution(self) -> None:
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，"
            "最后一行【静默】【@列表：900101】",
            "Chat",
        )
        self.assertEqual(result["status"], "COMPLETED")
        self._wait_no_group_card(result)
        self.assertEqual(len(_cards(result["requests"], "IM_ROBOT")), 1)

    def test_group_delivery_failure_does_not_block_private(self) -> None:
        _DingTalkStub.fail_group = True
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，最后一行【@列表：900101】",
            "Chat",
        )
        # Webhooks run after channel delivery, including failed group requests.
        self.assertEqual(len(self._wait_webhook(result)), 1)
        self.assertEqual(result["status"], "COMPLETED")
        self.assertEqual(_cards(result["requests"], "IM_GROUP"), [])
        self.assertEqual(len(_cards(result["requests"], "IM_ROBOT")), 1)
        failed_group_calls = [
            entry for entry in result["requests"] if entry.get("forced_failure")
        ]
        self.assertEqual(len(failed_group_calls), 1)

    def test_claudecode_real_execution(self) -> None:
        result = self._execute("只输出：测试，现在时间：{{time}}", "ClaudeCode")
        self._wait_group_card(result)
        self.assertEqual(result["status"], "COMPLETED")
        self.assertTrue(result["summary"])
        self.assertEqual(len(_cards(result["requests"], "IM_GROUP")), 1)

    def test_claudecode_silent_execution(self) -> None:
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，最后一行【静默】",
            "ClaudeCode",
        )
        self.assertEqual(result["status"], "COMPLETED")
        self._wait_no_group_card(result)
        self.assertEqual(len(_cards(result["requests"], "IM_ROBOT")), 1)

    def test_claudecode_mention_execution(self) -> None:
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，最后一行【@列表：900101】",
            "ClaudeCode",
        )
        self._wait_group_card(result)
        self.assertEqual(result["status"], "COMPLETED")
        group = _cards(result["requests"], "IM_GROUP")
        self.assertEqual(len(group), 1)
        self.assertIn("900101", group[0]["imGroupOpenDeliverModel"]["atUserIds"])

    def test_claudecode_silence_wins_over_mention(self) -> None:
        result = self._execute(
            "只输出两行：第一行“测试，现在时间：{{time}}”，"
            "最后一行【静默】【@列表：900101】",
            "ClaudeCode",
        )
        self.assertEqual(result["status"], "COMPLETED")
        self._wait_no_group_card(result)
        self.assertEqual(len(_cards(result["requests"], "IM_ROBOT")), 1)


class CoordinateSubscriptionNotification(SubscriptionExecutionFixture):
    def test_claudecode_target_switch_keeps_model_history(self) -> None:
        self.shell_type = "ClaudeCode"
        model_url = "http://localhost:9999"
        first_device = os.environ.get("E2E_DEVICE_ID", "e2e-claudecode-device")
        second_device = os.environ.get(
            "E2E_COMPACTION_DEVICE_ID", "e2e-claudecode-compaction-device"
        )
        self.assertNotEqual(
            first_device, second_device, "The switch test needs distinct device IDs"
        )
        devices = {
            item["device_id"]: item
            for item in self._api("GET", "/api/devices").json()["items"]
        }
        for device in (first_device, second_device):
            self.assertIn(device, devices)
            self.assertEqual(devices[device]["status"], "online")
        first_route = devices[first_device].get("socket_device_id") or first_device
        second_route = devices[second_device].get("socket_device_id") or second_device
        self.assertNotEqual(
            first_route, second_route, "The switch test needs distinct device routes"
        )
        first_prompt = f"device-switch-first-{self.suffix}"
        first_reply = f"device-switch-reply-{self.suffix}"
        second_prompt = f"device-switch-second-{self.suffix}"
        for prompt, reply in ((first_prompt, first_reply), (second_prompt, "Switched")):
            self.client.post(
                f"{model_url}/stream-rules",
                json={"matchText": prompt, "responseContent": reply},
            ).raise_for_status()
            self.addCleanup(
                self.client.delete,
                f"{model_url}/stream-rules",
                params={"matchText": prompt},
            )
        team = self._create_shell_resources("ClaudeCode")
        subscription = self._create_subscription(
            first_prompt, team, None, preserve_history=True, device_id=first_device
        )
        path = f"/api/subscriptions/{subscription}"
        first_execution = self._api("POST", f"{path}/trigger").json()
        first = self._wait_execution(subscription, first_execution["id"])
        if first["task_id"]:
            self.created.append(("task", first["task_id"]))
        self.assertEqual(first["status"], "COMPLETED", first["error"])
        self.assertIn(first_reply, first["summary"])
        self.client.delete(
            f"{model_url}/stream-rules", params={"matchText": first_prompt}
        ).raise_for_status()

        self._api(
            "PUT",
            path,
            json={
                "prompt_template": second_prompt,
                "execution_target": {"type": "local", "device_id": second_device},
            },
        )
        second_execution = self._api("POST", f"{path}/trigger").json()
        second = self._wait_execution(subscription, second_execution["id"])
        if second["task_id"] and second["task_id"] != first["task_id"]:
            self.created.append(("task", second["task_id"]))
        self.assertEqual(second["status"], "COMPLETED", second["error"])
        self.assertIn("Switched", second["summary"])
        self.assertEqual(second["task_id"], first["task_id"])
        with SessionLocal() as db:
            task = db.get(TaskResource, second["task_id"])
            self.assertEqual(task.json["spec"]["device_id"], second_device)
            saved = db.get(Kind, subscription)
            self.assertEqual(saved.json["_internal"]["bound_task_id"], task.id)
            assistants = (
                db.query(Subtask)
                .filter(
                    Subtask.task_id == task.id, Subtask.role == SubtaskRole.ASSISTANT
                )
                .order_by(Subtask.message_id)
                .all()
            )
            self.assertEqual(len(assistants), 2)
            self.assertEqual(assistants[0].executor_name, f"device-{first_route}")
            self.assertEqual(assistants[1].executor_name, f"device-{second_route}")

        captures = self.client.get(f"{model_url}/captured-requests")
        captures.raise_for_status()
        prompts = [
            json.dumps(capture["body"].get("messages", []))
            for capture in captures.json()
            if capture["url"].split("?", 1)[0].endswith("/messages")
        ]
        self.assertTrue(
            any(
                all(
                    marker in prompt
                    for marker in (first_prompt, first_reply, second_prompt)
                )
                for prompt in prompts
            ),
            "The new device model call did not receive both earlier turns and the current prompt",
        )

    def test_silent_report_survives_coordinate_capability_warning(self) -> None:
        self._assert_coordinate_report_delivery(
            "No incidents in the scheduled check", "【静默】", []
        )

    def test_coordinate_report_delivers_mention_once(self) -> None:
        self._assert_coordinate_report_delivery(
            "Four playback failures.\nThe manifest requests returned empty responses.",
            "【@列表：900101,900102】",
            ["900101", "900102"],
        )

    def _assert_coordinate_report_delivery(
        self, summary: str, directive: str, mention_ids: list[str]
    ) -> None:
        self.shell_type = "ClaudeCode"
        marker = f"coordinate-report-{self.suffix}"
        report = f"{summary}\n{directive}"
        model_endpoint = "http://localhost:9999/tool-scenarios"
        self.client.post(
            model_endpoint,
            json={
                "matchText": marker,
                "steps": [
                    {
                        "toolCalls": [
                            {
                                "toolName": "StructuredOutput",
                                "arguments": {"final_report": report},
                            }
                        ]
                    },
                    {"responseContent": "Structured report submitted."},
                ],
            },
        ).raise_for_status()
        self.addCleanup(
            self.client.delete, model_endpoint, params={"matchText": marker}
        )
        team = self._create_shell_resources("ClaudeCode", coordinate=True)
        channel = self._create_messager_channel()
        subscription = self._create_subscription(
            f"{marker} Submit the business report through StructuredOutput.",
            team,
            channel,
            managed=True,
        )
        notification_settings = self._api(
            "GET", f"/api/subscriptions/{subscription}/developer/notification-settings"
        ).json()
        self.assertEqual(notification_settings["notification_level"], "notify")
        self.assertEqual(notification_settings["notification_channel_ids"], [channel])
        self.assertEqual(
            notification_settings["channel_binding_configs"],
            [
                {
                    "channel_id": channel,
                    "bind_private": True,
                    "bind_group": True,
                    "group_conversation_id": f"cid-e2e-{self.suffix}",
                    "group_name": "E2E group",
                }
            ],
        )
        trigger = self._api("POST", f"/api/subscriptions/{subscription}/trigger").json()
        execution = self._wait_execution(subscription, trigger["id"])
        if execution["task_id"]:
            self.created.append(("task", execution["task_id"]))
        self.assertEqual(execution["status"], "COMPLETED", execution["error"])
        self.assertEqual(execution["summary"], summary)
        task = self._api("GET", f"/api/tasks/{execution['task_id']}").json()
        assistant = next(
            item for item in task["subtasks"] if item["role"] == "ASSISTANT"
        )
        self.assertEqual(assistant["result"]["final_report"], report)
        transcript = assistant["result"]["value"]
        self.assertIn("ClaudeCode team capability warning", transcript)
        self.assertIn(
            "MCP servers omitted because their configuration could not be enforced",
            transcript,
        )
        self.assertEqual(transcript.count(report), 1)
        self.assertLess(
            transcript.index(report),
            transcript.index("ClaudeCode team capability warning"),
        )

        # The webhook is sent after DingTalk delivery, so its arrival closes
        # the observation window without a fixed delay.
        self._wait_webhook(execution)
        group = _cards(execution["requests"], "IM_GROUP")
        self.assertEqual(len(group), 1 if mention_ids else 0)
        if mention_ids:
            card = group[0]
            self.assertCountEqual(
                card["imGroupOpenDeliverModel"]["atUserIds"], mention_ids
            )
            group_content = card["cardData"]["cardParamMap"]["content"]
            self.assertEqual(group_content.count(summary), 1)
            self.assertNotIn(directive, group_content)
            self.assertNotIn("ClaudeCode team capability warning", group_content)
        private = _cards(execution["requests"], "IM_ROBOT")
        self.assertEqual(len(private), 1)
        private_content = private[0]["cardData"]["cardParamMap"]["content"]
        self.assertIn(summary, private_content)
        self.assertNotIn(directive, private_content)
        self.assertNotIn("ClaudeCode team capability warning", private_content)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--coordinate", action="store_true")
    args = parser.parse_args()
    report_dir = Path(os.environ["E2E_REPORT_DIR"])
    report_dir.mkdir(parents=True, exist_ok=True)
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(
        CoordinateSubscriptionNotification
        if args.coordinate
        else SubscriptionExecutionNotificationDirectives
    )
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    (report_dir / "result.json").write_text(
        json.dumps(
            {
                "sha": os.environ.get("E2E_TEST_SHA"),
                "command": f"{COMMAND} --coordinate" if args.coordinate else COMMAND,
                "tests": result.testsRun,
                "failures": len(result.failures),
                "errors": len(result.errors),
            },
            indent=2,
        )
        + "\n"
    )
    raise SystemExit(0 if result.wasSuccessful() else 1)
