# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Real Executor/Backend coverage for rotating Codex task credentials."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import stat
import subprocess
import tempfile
import time
import unittest
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import httpx
from e2e.cloud_gateway_goal_recovery import Executor, bearer, checked, wait_for
from jose import jwt

from app.core.config import settings

TASK_TOKEN_ENDPOINT = "/api/users/me/wegent-runtime"
USER_ENDPOINT = "/api/users/me"
CREDENTIAL_RECORD_PATTERN = re.compile(
    r"codex thread credential recorded thread_id=(\S+) "
    r"task_shell_identity_sha256=([0-9a-f]{64})"
)


class CodexTaskTokenRefresh(unittest.TestCase):
    def setUp(self) -> None:
        self.marker = "token-refresh-" + uuid.uuid4().hex[:12]
        self.base = os.environ["E2E_API_URL"].rstrip("/")
        self.api = httpx.Client(base_url=self.base, timeout=8, trust_env=False)
        self.model = httpx.Client(
            base_url=f"{os.environ['E2E_MODEL_URL'].rstrip('/')}/e2e/{self.marker}",
            timeout=8,
            trust_env=False,
        )
        self.addCleanup(self.api.close)
        self.addCleanup(self.model.close)
        home = tempfile.TemporaryDirectory(prefix="codex-token-refresh-")
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.workspace = self.home / "work"
        self.workspace.mkdir()
        self.owner_token, self.owner, self.owner_name = self.login()
        self.key, self.key_id = self.device_key()
        self.real_codex = (
            os.environ.get("E2E_REAL_CODEX_BINARY") or os.environ["CODEX_BINARY_PATH"]
        )
        if not Path(self.real_codex).is_file():
            raise AssertionError(f"Real Codex binary is unavailable: {self.real_codex}")

    def login(self) -> tuple[str, int, str]:
        token = checked(
            self.api.post(
                "/api/auth/login",
                json={
                    "user_name": "admin",
                    "password": os.environ["E2E_BOOTSTRAP_ADMIN_PASSWORD"],
                },
            )
        )["access_token"]
        user = checked(self.api.get(USER_ENDPOINT, headers=bearer(token)))
        return token, int(user["id"]), str(user["user_name"])

    def device_key(self) -> tuple[str, int]:
        key = checked(
            self.api.post(
                "/api/api-keys",
                headers=bearer(self.owner_token),
                json={"name": self.marker},
            )
        )
        self.addCleanup(
            self.api.delete,
            f"/api/api-keys/{key['id']}",
            headers=bearer(self.owner_token),
        )
        self.addCleanup(
            self.api.delete,
            f"/api/devices/{self.marker}",
            headers=bearer(self.owner_token),
        )
        return key["key"], int(key["id"])

    def model_config(self) -> dict[str, Any]:
        base_url = str(self.model.base_url)
        return {
            "model": "openai",
            "model_id": self.marker,
            "model_name": self.marker,
            "model_namespace": "default",
            "api_format": "responses",
            "protocol": "openai-responses",
            "codex_catalog_model_id": "wework-gpt-5.6-sol",
            "base_url": base_url + "v1",
            "api_key": "mock-model-key",
            "runtime_config": {"codex": {"use_user_config": False, "configured": True}},
        }

    def task_token(
        self,
        subtask: int,
        *,
        ttl_seconds: int = 3600,
        project_group_execution: bool = False,
    ) -> str:
        payload: dict[str, Any] = {
            "task_id": 0,
            "subtask_id": subtask,
            "user_id": self.owner,
            "user_name": self.owner_name,
            "dispatch_id": None,
            "dispatch_role": None,
            "manager_agent_id": None,
            "exp": int(time.time()) + ttl_seconds,
            "type": "task_token",
        }
        if project_group_execution:
            payload["project_group_execution"] = True
        return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.ALGORITHM)

    def fingerprint(self, token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    def execution_request(
        self,
        subtask: int,
        prompt: str,
        token: str,
        *,
        new_session: bool,
    ) -> dict[str, Any]:
        return {
            "task_id": 0,
            "subtask_id": subtask,
            "user_id": self.owner,
            "user_name": self.owner_name,
            "prompt": prompt,
            "new_session": new_session,
            "bot": [{"shell_type": "Codex"}],
            "model_config": self.model_config(),
            "auth_token": token,
            "system_prompt": "Return deterministic E2E responses.",
            "backend_url": self.base + "/api",
        }

    def configure_turn(
        self,
        prompt: str,
        endpoint: str,
        final_content: str,
    ) -> None:
        command = (
            "set -eu\n"
            'token="$(printenv AUTH_TOKEN)"\n'
            'fingerprint="$(printf \'%s\' "$token" | sha256sum | cut -d " " -f 1)"\n'
            "status=\"$(curl -sS -o /dev/null -w '%{http_code}' "
            f'-H "Authorization: Bearer $token" \'{self.base}{endpoint}\')"\n'
            "printf 'E2E_TURN=%s E2E_FINGERPRINT=%s E2E_STATUS=%s\\n' "
            f'{shlex.quote(prompt)} "$fingerprint" "$status"'
        )
        scenario = {
            "matchText": prompt,
            "steps": [
                {
                    "toolCalls": [
                        {"toolName": "exec_command", "arguments": {"cmd": command}}
                    ]
                },
                {"responseContent": final_content},
            ],
        }
        checked(self.model.post("/tool-scenarios", json=scenario))
        checked(
            self.model.post(
                "/stream-rules",
                json={
                    "matchText": prompt,
                    "responseContent": "COMPACT_SUMMARY_" + prompt,
                    "chunkDelayMs": 0,
                },
            )
        )
        self.addCleanup(
            self.model.delete,
            "/tool-scenarios",
            params={"matchText": prompt},
        )
        self.addCleanup(
            self.model.delete, "/stream-rules", params={"matchText": prompt}
        )

    def create_task(
        self,
        executor: Executor,
        prompt: str,
        token: str,
    ) -> tuple[str, dict[str, str]]:
        task_id = f"{self.marker}-{uuid.uuid4().hex[:8]}"
        started = executor.rpc(
            "runtime.tasks.create",
            taskId=task_id,
            title=prompt,
            runtime="codex",
            workspacePath=str(self.workspace),
            message=prompt,
            executionRequest=self.execution_request(1, prompt, token, new_session=True),
        )
        self.assertTrue(started.get("accepted"), started)
        address = {
            "deviceId": started["deviceId"],
            "taskId": task_id,
            "workspacePath": str(self.workspace),
        }
        return task_id, address

    def send_turn(
        self,
        executor: Executor,
        task_id: str,
        address: dict[str, str],
        prompt: str,
        token: str,
        subtask: int,
    ) -> None:
        sent = executor.rpc(
            "runtime.tasks.send",
            taskId=task_id,
            address=address,
            message=prompt,
            executionRequest=self.execution_request(
                subtask,
                prompt,
                token,
                new_session=False,
            ),
        )
        self.assertTrue(sent.get("accepted"), sent)

    def wait_for_turn(
        self, executor: Executor, task_id: str, prompt: str, timeout: float = 120
    ) -> tuple[str, int]:
        # A follow-up can briefly see the previous "done" state and its tool
        # output in the model history. Only this turn's output proves it ran.
        pattern = re.compile(
            rf"E2E_TURN={re.escape(prompt)} "
            r"E2E_FINGERPRINT=([0-9a-f]{64}) E2E_STATUS=(\d{3})"
        )

        def completed() -> tuple[str, int] | None:
            task = executor.rpc("runtime.tasks.get", taskId=task_id)["task"]
            if task.get("status") == "failed":
                raise AssertionError(json.dumps(task, ensure_ascii=False))
            if task.get("status") != "done" or task.get("running", False):
                return None
            response = self.model.get("/tool-scenarios", params={"matchText": prompt})
            if response.status_code == 404:
                return None
            response.raise_for_status()
            scenario = response.json()
            if scenario["nextStep"] < len(scenario["steps"]):
                return None
            latest = scenario["capturedRequests"][-1]
            match = pattern.search(json.dumps(latest["input"]))
            if not match:
                self.fail(f"Missing tool output for completed turn {prompt}")
            return match[1], int(match[2])

        return wait_for(
            f"task {task_id} completion and tool output for {prompt}",
            completed,
            timeout,
        )

    def thread_id(self, executor: Executor, task_id: str) -> str:
        thread_id = executor.rpc("runtime.tasks.get", taskId=task_id)["task"].get(
            "threadId"
        )
        self.assertIsInstance(thread_id, str)
        self.assertTrue(thread_id)
        return thread_id

    def unload_count(self, log: str) -> int:
        return log.count("codex thread admission requires unloading")

    def recorded_credentials(self, log: str, thread_id: str) -> list[str]:
        return [
            fingerprint
            for match_thread_id, fingerprint in CREDENTIAL_RECORD_PATTERN.findall(log)
            if match_thread_id == thread_id
        ]

    def backend_status(self, token: str, endpoint: str) -> int:
        return self.api.get(endpoint, headers=bearer(token)).status_code

    def connect(self, executor: Executor) -> None:
        checked(self.api.get("/api/devices/runtime-owner", headers=bearer(self.key)))
        connected = executor.rpc(
            "executor.backend.configure",
            backend_url=self.base,
            auth_token=self.key,
            authenticated_user_id=self.owner,
            device_type="remote",
        )
        self.assertTrue(connected["connected"], connected)

    def write_cloud_failure_proxy(self) -> Path:
        proxy = self.home / "codex-cloud-failure-proxy.py"
        proxy.write_text(
            """#!/usr/bin/env python3
import json
import os
import subprocess
import sys
import signal
import threading

real = os.environ["E2E_REAL_CODEX_BINARY"]
flag = os.environ["E2E_CODEX_FAIL_RESUME_FLAG"]
child = subprocess.Popen(
    [real, *sys.argv[1:]],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=None,
    bufsize=0,
)
write_lock = threading.Lock()

def forward_output():
    assert child.stdout is not None
    while True:
        chunk = child.stdout.readline()
        if not chunk:
            break
        with write_lock:
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()

reader = threading.Thread(target=forward_output, daemon=True)
reader.start()

def terminate(signum, frame):
    del signum, frame
    child.terminate()
    raise SystemExit(0)

signal.signal(signal.SIGTERM, terminate)
signal.signal(signal.SIGINT, terminate)
try:
    for line in sys.stdin.buffer:
        fail_resume = os.path.exists(flag) and b'"thread/resume"' in line
        if fail_resume:
            os.remove(flag)
            request = json.loads(line)
            response = {
                "id": request.get("id"),
                "error": {
                    "code": -32603,
                    "message": (
                        "failed to load configuration: "
                        "timed out refreshing cloud config bundle"
                    ),
                },
            }
            with write_lock:
                sys.stdout.buffer.write(json.dumps(response).encode() + b"\\n")
                sys.stdout.buffer.flush()
            continue
        assert child.stdin is not None
        child.stdin.write(line)
        child.stdin.flush()
finally:
    if child.stdin is not None:
        child.stdin.close()
code = child.wait()
reader.join(timeout=5)
raise SystemExit(code)
"""
        )
        proxy.chmod(proxy.stat().st_mode | stat.S_IXUSR)
        return proxy

    @contextmanager
    def executor(self, *, cloud_failure_proxy: bool = False) -> Iterator[Executor]:
        log_path = self.home / f"executor-{uuid.uuid4().hex[:8]}.log"
        flag = self.home / "fail-resume-once"
        binary = self.real_codex
        codex_home = self.home / "codex"
        codex_home.mkdir(parents=True, exist_ok=True)
        if cloud_failure_proxy:
            binary = str(self.write_cloud_failure_proxy())
        env = {
            **os.environ,
            "HOME": str(self.home),
            "WEGENT_EXECUTOR_HOME": str(self.home / "executor"),
            "WEGENT_CODEX_HOME": str(codex_home),
            "CODEX_HOME": str(codex_home),
            "CODEX_BINARY_PATH": binary,
            "E2E_REAL_CODEX_BINARY": self.real_codex,
            "E2E_CODEX_FAIL_RESUME_FLAG": str(flag),
            "WEWORK_CODEX_SUBSCRIPTION_ENABLED": "true",
            "LOCAL_WORKSPACE_ROOT": str(self.workspace),
            "EXECUTOR_MODE": "local",
            "DEVICE_ID": self.marker,
            "WEGENT_APP_IPC_DEVICE_ID": self.marker,
            "BIND_SHELL": "claudecode",
            "VITE_WEWORK_E2E": "1",
        }
        for name in (
            "WEGENT_APP_IPC_ENDPOINT",
            "WEGENT_BACKEND_URL",
            "WEGENT_AUTH_TOKEN",
        ):
            env.pop(name, None)
        with (
            log_path.open("w") as log,
            subprocess.Popen(
                [os.environ["E2E_EXECUTOR_BINARY"]],
                cwd=self.workspace,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=log,
            ) as process,
        ):
            try:
                executor = Executor(process, log_path)
                self.connect(executor)
                yield executor
            except Exception:
                print(
                    re.sub(
                        r"\b(?:wg-[a-zA-Z0-9_-]+|eyJ[a-zA-Z0-9_.-]+)\b",
                        "[credential]",
                        "\n".join(
                            line
                            for line in log_path.read_text().splitlines()
                            if any(
                                marker in line
                                for marker in (
                                    "codex thread admission requires unloading",
                                    "codex model action reloads thread configuration",
                                    "codex thread credential recorded",
                                    "codex MCP request config compiled",
                                    "codex shared thread request started",
                                    "codex shared thread request finished",
                                )
                            )
                        )
                        + "\n--- executor log tail ---\n"
                        + log_path.read_text()[-12000:],
                    )
                )
                raise
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)

    def test_valid_token_is_reused_on_the_same_thread(self) -> None:
        first = "reuse-first-" + self.marker
        second = "reuse-second-" + self.marker
        token_a = self.task_token(1, ttl_seconds=7200)
        with self.executor() as executor:
            self.configure_turn(first, TASK_TOKEN_ENDPOINT, "FIRST_DONE_" + self.marker)
            task_id, address = self.create_task(executor, first, token_a)
            observed = self.wait_for_turn(executor, task_id, first)
            original_thread = self.thread_id(executor, task_id)
            self.assertEqual(observed, (self.fingerprint(token_a), 200))
            unloads_before = self.unload_count(executor.log.read_text())

            self.configure_turn(
                second, TASK_TOKEN_ENDPOINT, "SECOND_DONE_" + self.marker
            )
            self.send_turn(
                executor,
                task_id,
                address,
                second,
                token_a,
                2,
            )
            credential, status = self.wait_for_turn(executor, task_id, second)
            self.assertEqual(self.thread_id(executor, task_id), original_thread)
            self.assertEqual(
                self.unload_count(executor.log.read_text()), unloads_before
            )

        self.assertEqual(credential, self.fingerprint(token_a))
        self.assertEqual(status, 200)
        self.assertEqual(self.backend_status(token_a, TASK_TOKEN_ENDPOINT), 200)

    def test_expired_token_is_rejected_and_followup_uses_new_token(self) -> None:
        first = "expiry-first-" + self.marker
        second = "expiry-second-" + self.marker
        with self.executor() as executor:
            expired = self.task_token(1, ttl_seconds=45)
            fresh = self.task_token(2, ttl_seconds=3600)
            self.configure_turn(first, TASK_TOKEN_ENDPOINT, "FIRST_DONE_" + self.marker)
            task_id, address = self.create_task(executor, first, expired)
            observed = self.wait_for_turn(executor, task_id, first)
            original_thread = self.thread_id(executor, task_id)
            self.assertEqual(observed, (self.fingerprint(expired), 200))
            unloads_before = self.unload_count(executor.log.read_text())
            wait_for(
                "old task token rejection",
                lambda: self.backend_status(expired, TASK_TOKEN_ENDPOINT) == 401,
                90,
            )

            self.configure_turn(
                second, TASK_TOKEN_ENDPOINT, "SECOND_DONE_" + self.marker
            )
            self.send_turn(executor, task_id, address, second, fresh, 2)
            self.assertEqual(
                self.wait_for_turn(executor, task_id, second),
                (self.fingerprint(fresh), 200),
            )
            self.assertEqual(self.thread_id(executor, task_id), original_thread)
            log = executor.log.read_text()
            self.assertEqual(self.unload_count(log), unloads_before + 1)
            recorded = self.recorded_credentials(log, original_thread)
            self.assertTrue(recorded, "Expiry recovery did not record a credential")
            self.assertEqual(recorded[-1], self.fingerprint(fresh))

    def test_authorization_downgrade_reloads_before_next_turn(self) -> None:
        first = "permission-first-" + self.marker
        second = "permission-second-" + self.marker
        personal = self.task_token(1, ttl_seconds=7200)
        project_group = self.task_token(
            2, ttl_seconds=7200, project_group_execution=True
        )
        with self.executor() as executor:
            self.configure_turn(first, TASK_TOKEN_ENDPOINT, "FIRST_DONE_" + self.marker)
            task_id, address = self.create_task(executor, first, personal)
            observed = self.wait_for_turn(executor, task_id, first)
            original_thread = self.thread_id(executor, task_id)
            self.assertEqual(observed, (self.fingerprint(personal), 200))

            self.configure_turn(
                second, TASK_TOKEN_ENDPOINT, "SECOND_DONE_" + self.marker
            )
            self.send_turn(executor, task_id, address, second, project_group, 2)
            used, status = self.wait_for_turn(executor, task_id, second)
            self.assertEqual(self.thread_id(executor, task_id), original_thread)

        self.assertEqual(used, self.fingerprint(project_group))
        self.assertEqual(status, 401)
        self.assertEqual(self.backend_status(personal, TASK_TOKEN_ENDPOINT), 200)
        self.assertEqual(self.backend_status(project_group, TASK_TOKEN_ENDPOINT), 401)

    def test_compact_recovery_records_the_restarted_credential(self) -> None:
        first = "compact-first-" + self.marker
        second = "compact-second-" + self.marker
        previous = self.task_token(1, ttl_seconds=7200)
        current = self.task_token(2, ttl_seconds=7200)
        with self.executor(cloud_failure_proxy=True) as executor:
            self.configure_turn(first, TASK_TOKEN_ENDPOINT, "FIRST_DONE_" + self.marker)
            task_id, address = self.create_task(executor, first, previous)
            observed = self.wait_for_turn(executor, task_id, first)
            original_thread = self.thread_id(executor, task_id)
            self.assertEqual(observed, (self.fingerprint(previous), 200))

            flag = self.home / "fail-resume-once"
            flag.write_text("1")
            compact = executor.rpc(
                "runtime.tasks.compact",
                timeout=210,
                taskId=task_id,
                address=address,
                executionRequest=self.execution_request(
                    2, first, current, new_session=False
                ),
                modelConfig=self.model_config(),
            )
            self.assertTrue(compact.get("success"), compact)
            self.assertEqual(self.thread_id(executor, task_id), original_thread)
            self.assertFalse(
                flag.exists(), "The injected resume failure was not consumed"
            )
            log = executor.log.read_text()
            self.assertIn(
                "codex auth degraded after cloud config failure",
                log,
            )
            recorded = self.recorded_credentials(log, original_thread)
            self.assertTrue(recorded, "Compact did not record a credential")
            self.assertEqual(recorded[-1], self.fingerprint(current))

            self.configure_turn(
                second, TASK_TOKEN_ENDPOINT, "SECOND_DONE_" + self.marker
            )
            self.send_turn(executor, task_id, address, second, current, 3)
            used, status = self.wait_for_turn(executor, task_id, second)
            self.assertEqual(self.thread_id(executor, task_id), original_thread)

        self.assertEqual(used, self.fingerprint(current))
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
