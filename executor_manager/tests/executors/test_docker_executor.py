# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import os
import subprocess
from unittest.mock import MagicMock, Mock, call, patch

import pytest
import requests

from executor_manager.executors.docker import executor as docker_executor_module
from executor_manager.executors.docker.executor import DockerExecutor
from shared.status import TaskStatus


class FakeCancelClock:
    """Advance time on sleep and simulated work, not on clock reads."""

    def __init__(self) -> None:
        self._now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self._now

    def advance(self, seconds: float) -> None:
        self._now += seconds

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.advance(seconds)


class TestDockerExecutor:
    """Test cases for DockerExecutor."""

    @pytest.mark.parametrize("owns_lease", [False, True])
    def test_delete_by_task_id_checks_lease_after_resolving_container(
        self, executor, mocker, owns_lease
    ):
        target = "a" * 64
        lookup = mocker.patch.object(
            docker_executor_module,
            "get_running_task_details",
            return_value={
                "status": "success",
                "containers": [
                    {"container_name": "old-container", "container_id": target}
                ],
            },
        )
        delete = mocker.patch.object(
            docker_executor_module,
            "delete_container",
            return_value={"status": "success"},
        )

        def can_delete():
            lookup.assert_called_once_with(
                label_selector="task_id=12345", include_stopped=True
            )
            return owns_lease

        result = executor.delete_executor_by_task_id("12345", can_delete=can_delete)

        lookup.assert_called_once()
        if owns_lease:
            assert result["status"] == "success"
            delete.assert_called_once_with(target)
        else:
            assert result["status"] == "failed"
            delete.assert_not_called()

    def test_workspace_mount_and_runtime_root_agree(
        self, executor, monkeypatch, tmp_path
    ):
        monkeypatch.setenv("EXECUTOR_WORKSPACE", str(tmp_path))
        command = []
        executor._add_workspace_mount(command)
        assert command == [
            "-v",
            f"{tmp_path}:/root/.wegent/workspace",
            "-e",
            "WORKSPACE_ROOT=/root/.wegent/workspace",
        ]
        assert list(tmp_path.iterdir()) == []

    def test_without_workspace_mount_uses_executor_home_default(
        self, executor, monkeypatch
    ):
        monkeypatch.delenv("EXECUTOR_WORKSPACE", raising=False)
        command = []
        executor._add_workspace_mount(command)
        assert command == []

    @pytest.fixture
    def mock_subprocess(self):
        """Mock subprocess module"""
        mock = MagicMock()
        mock.run = MagicMock()
        mock.CalledProcessError = subprocess.CalledProcessError
        mock.SubprocessError = subprocess.SubprocessError
        return mock

    @pytest.fixture
    def mock_requests(self):
        """Mock requests module"""
        mock = MagicMock()
        return mock

    @pytest.fixture
    def executor(self, mock_subprocess, mock_requests, callback_repository):
        """Create DockerExecutor instance with mocked dependencies"""
        # Mock docker availability check
        mock_subprocess.run.return_value = MagicMock(returncode=0)
        return DockerExecutor(
            subprocess_module=mock_subprocess, requests_module=mock_requests
        )

    @pytest.fixture
    def callback_repository(self, mocker):
        return mocker.patch(
            "executor_manager.services.sandbox.repository.get_sandbox_repository"
        ).return_value

    @pytest.fixture
    def sample_task(self):
        """Sample task data"""
        return {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_image": "test/executor:latest",
            "mode": "code",
            "type": "online",
        }

    def test_init_docker_available(self, mock_subprocess, mock_requests):
        """Test initialization when Docker is available"""
        mock_subprocess.run.return_value = MagicMock(returncode=0)
        executor = DockerExecutor(
            subprocess_module=mock_subprocess, requests_module=mock_requests
        )
        assert executor is not None
        mock_subprocess.run.assert_called_once()

    def test_init_docker_not_available(self, mock_subprocess, mock_requests):
        """Test initialization when Docker is not available"""
        mock_subprocess.run.side_effect = FileNotFoundError("docker not found")
        with pytest.raises(RuntimeError, match="Docker is not available"):
            DockerExecutor(
                subprocess_module=mock_subprocess, requests_module=mock_requests
            )

    def test_extract_task_info(self, executor, sample_task):
        """Test extracting task information"""
        info = executor._extract_task_info(sample_task)
        assert info["task_id"] == 123
        assert info["subtask_id"] == 456
        assert info["user_name"] == "test_user"
        assert info["executor_name"] is None

    def test_extract_task_info_with_executor_name(self, executor):
        """Test extracting task info with existing executor name"""
        task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_name": "existing-executor",
        }
        info = executor._extract_task_info(task)
        assert info["executor_name"] == "existing-executor"

    def test_extract_task_info_defaults(self, executor):
        """Test extracting task info with missing fields"""
        task = {}
        info = executor._extract_task_info(task)
        assert info["task_id"] == -1
        assert info["subtask_id"] == -1
        assert info["user_name"] == "unknown"

    def test_get_executor_image_from_task(self, executor, sample_task):
        """Test getting executor image from task"""
        image = executor._get_executor_image(sample_task)
        assert image == "test/executor:latest"

    @patch.dict(os.environ, {"EXECUTOR_IMAGE": ""}, clear=False)
    def test_get_executor_image_missing(self, executor):
        """Test getting executor image when missing"""
        task = {}
        with pytest.raises(ValueError, match="Executor image not provided"):
            executor._get_executor_image(task)

    @patch.object(docker_executor_module, "PORT_RANGE_MIN", 12000)
    @patch.object(docker_executor_module, "PORT_RANGE_MAX", 12100)
    @patch.object(docker_executor_module, "build_callback_url")
    def test_prepare_docker_command(self, mock_callback, executor, sample_task):
        """Test preparing Docker run command"""
        mock_callback.return_value = "http://callback.url"
        sample_task["skill_identity_token"] = "skill-jwt"

        task_info = executor._extract_task_info(sample_task)
        executor_name = "test-executor"
        executor_image = "test/executor:latest"

        cmd = executor._prepare_docker_command(
            sample_task, task_info, executor_name, executor_image
        )

        assert "docker" in cmd
        assert "run" in cmd
        assert "-d" in cmd
        assert "--name" in cmd
        assert executor_name in cmd
        assert executor_image in cmd
        assert any("task_id=123" in str(item) for item in cmd)
        assert any("subtask_id=456" in str(item) for item in cmd)
        assert "WEGENT_SKILL_USER_NAME=test_user" in cmd
        assert "WEGENT_SKILL_IDENTITY_TOKEN=skill-jwt" in cmd
        assert "EXECUTOR_MODE=docker" in cmd
        assert "PORT=10001" in cmd
        assert cmd[cmd.index("-p") + 1] == "12000-12100:10001"
        assert not any(
            isinstance(item, str) and item.startswith("TASK_INFO=") for item in cmd
        )

    @patch.object(docker_executor_module, "build_callback_url")
    def test_prepare_docker_command_includes_callback_token(
        self, mock_callback, executor
    ):
        """New and legacy callback credentials both reach the runtime."""
        mock_callback.return_value = "http://callback.url"
        task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_image": "test/executor:latest",
            "executor_callback_token": "callback-token",
        }
        task_info = executor._extract_task_info(task)

        cmd = executor._prepare_docker_command(
            task, task_info, "test-executor", "test/executor:latest"
        )

        assert "CALLBACK_URL=http://callback.url" in cmd
        assert "EXECUTOR_CALLBACK_TOKEN=callback-token" in cmd
        assert "EXECUTOR_CALLBACK_SCOPE=task" in cmd

    @patch.dict(os.environ, {"TASK_API_DOMAIN": "http://backend:8000"}, clear=False)
    @patch.object(docker_executor_module, "build_callback_url")
    def test_prepare_docker_command_adds_task_api_domain(
        self, mock_callback, executor, sample_task
    ):
        """Docker containers should expose the task API domain."""
        mock_callback.return_value = "http://callback.url"

        task_info = executor._extract_task_info(sample_task)
        cmd = executor._prepare_docker_command(
            sample_task, task_info, "test-executor", "test/executor:latest"
        )

        assert "TASK_API_DOMAIN=http://backend:8000" in cmd
        assert "WEGENT_BACKEND_URL=http://backend:8000" not in cmd

    @pytest.mark.parametrize("value", [None, "1", "0"])
    @patch.object(
        docker_executor_module, "build_callback_url", return_value="http://callback.url"
    )
    def test_prepare_docker_command_forwards_stdout_debug_flag(
        self, mock_callback, executor, sample_task, monkeypatch, value
    ):
        name = "WEGENT_DEBUG_CLAUDE_STDOUT"
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)

        cmd = executor._prepare_docker_command(
            sample_task,
            executor._extract_task_info(sample_task),
            "test-executor",
            "test/executor:latest",
        )

        matches = [arg for arg in cmd if arg.startswith(f"{name}=")]
        assert matches == ([] if value is None else [f"{name}={value}"])
        if matches:
            assert cmd[cmd.index(matches[0]) - 1] == "-e"

    @patch.dict(
        os.environ,
        {
            "GIT_TOKEN_AES_KEY": "12345678901234567890123456789012",
            "GIT_TOKEN_AES_IV": "1234567890123456",
        },
        clear=False,
    )
    @patch.object(docker_executor_module, "build_callback_url")
    def test_prepare_docker_command_passes_git_token_keys(
        self, mock_callback, executor, sample_task
    ):
        """The backend hands over the git token as stored, which is encrypted.

        Without these keys the executor finds a credential it cannot read, drops it,
        and git falls back to prompting for a username -- surfacing as "could not
        read Username for ..." with nothing pointing at the missing key.
        """
        mock_callback.return_value = "http://callback.url"

        task_info = executor._extract_task_info(sample_task)
        cmd = executor._prepare_docker_command(
            sample_task, task_info, "test-executor", "test/executor:latest"
        )

        assert "GIT_TOKEN_AES_KEY=12345678901234567890123456789012" in cmd
        assert "GIT_TOKEN_AES_IV=1234567890123456" in cmd

    @patch.dict(
        os.environ, {"GIT_TOKEN_AES_KEY": "", "GIT_TOKEN_AES_IV": ""}, clear=False
    )
    @patch.object(docker_executor_module, "build_callback_url")
    def test_prepare_docker_command_omits_empty_git_token_keys(
        self, mock_callback, executor, sample_task
    ):
        """An empty key would have the executor decrypt with a default, producing a
        wrong token that fails as an authentication error rather than as the
        configuration error it is."""
        mock_callback.return_value = "http://callback.url"

        task_info = executor._extract_task_info(sample_task)
        cmd = executor._prepare_docker_command(
            sample_task, task_info, "test-executor", "test/executor:latest"
        )

        assert not [arg for arg in cmd if arg.startswith("GIT_TOKEN_AES_")]

    @patch.object(docker_executor_module, "build_callback_url")
    def test_prepare_docker_command_sandbox_env_vars(self, mock_callback, executor):
        """Test sandbox command uses sandbox-specific env vars without TASK_INFO."""
        mock_callback.return_value = "http://callback.url"
        sandbox_task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_image": "test/executor:latest",
            "type": "sandbox",
            "auth_token": "token-123",
            "skill_identity_token": "skill-jwt",
            "executor_callback_token": "callback-token",
        }

        task_info = executor._extract_task_info(sandbox_task)
        cmd = executor._prepare_docker_command(
            sandbox_task, task_info, "sandbox-executor", "test/executor:latest"
        )

        assert "AUTH_TOKEN=token-123" in cmd
        assert "EXECUTOR_CALLBACK_SCOPE=sandbox" in cmd
        assert "TASK_ID=123" in cmd
        assert "EXECUTOR_MODE=docker" in cmd
        assert "WEGENT_SKILL_USER_NAME=test_user" in cmd
        assert "WEGENT_SKILL_IDENTITY_TOKEN=skill-jwt" in cmd
        assert not any(
            isinstance(item, str) and item.startswith("TASK_INFO=") for item in cmd
        )

    def test_add_workspace_mount_creates_missing_host_directory(
        self, executor, tmp_path, monkeypatch
    ):
        """Docker bind mounts must point at an existing host directory."""
        workspace = tmp_path / "executor-workspace"
        monkeypatch.setenv("EXECUTOR_WORKSPACE", str(workspace))
        cmd = []

        executor._add_workspace_mount(cmd)

        assert workspace.is_dir()
        assert cmd == [
            "-v",
            f"{workspace}:/root/.wegent/workspace",
            "-e",
            "WORKSPACE_ROOT=/root/.wegent/workspace",
        ]

    def test_submit_executor_existing_container_success(self, executor):
        """Test submitting executor to existing container successfully"""
        task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_name": "existing-executor",
        }

        with (
            patch.object(
                executor,
                "get_container_status",
                return_value={"exists": True, "status": "running"},
            ),
            patch.object(
                executor, "wait_instance_ready", return_value={"port": 8080}
            ) as mock_wait_ready,
            patch.object(
                executor,
                "dispatch_task_to_instance",
                return_value={"status": "success", "error_msg": ""},
            ) as mock_dispatch,
            patch.object(executor, "register_task_for_heartbeat") as mock_register,
        ):
            result = executor.submit_executor(task)

        assert result["status"] == "success"
        assert result["executor_name"] == "existing-executor"
        assert task["executor_name"] == "existing-executor"
        assert task["executor_namespace"] == ""
        mock_wait_ready.assert_called_once_with("existing-executor")
        mock_dispatch.assert_called_once_with(task, "existing-executor", {"port": 8080})
        mock_register.assert_called_once()

    @pytest.mark.parametrize("inspect_times_out", [True, False])
    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_submit_sandbox_restore_retry_checks_reserved_name(
        self, mock_run, executor, mocker, inspect_times_out
    ):
        name = "reserved-sandbox-retry"
        if inspect_times_out:
            mock_run.side_effect = subprocess.TimeoutExpired("docker inspect", 10)
        else:
            mock_run.return_value = subprocess.CompletedProcess(
                args=[], returncode=1, stdout="", stderr=f"No such object: {name}"
            )
        create = mocker.patch.object(executor, "_create_new_container")
        delete = mocker.patch.object(docker_executor_module, "delete_container")

        result = executor.submit_executor(
            {
                "type": "sandbox",
                "task_id": 123,
                "executor_name": name,
                "prepare_only": True,
            }
        )

        mock_run.assert_called_once()
        assert mock_run.call_args.args[0][:2] == ["docker", "inspect"]
        assert mock_run.call_args.args[0][-1] == name
        assert mock_run.call_args.kwargs["timeout"] == 10
        assert result["executor_name"] == name
        delete.assert_not_called()
        if inspect_times_out:
            assert result["status"] == "failed"
            assert result["retryable"] is True
            create.assert_not_called()
        else:
            assert result["status"] == "success"
            create.assert_called_once()

    def test_submit_executor_injects_generated_executor_name_into_openai_metadata(
        self, executor
    ):
        """Generated executor names should reach the container callback payload."""
        task = {
            "model": "claude-code",
            "input": "hello",
            "metadata": {
                "task_id": 123,
                "subtask_id": 456,
                "user": {"name": "test_user"},
                "type": "online",
            },
        }

        with (
            patch.object(
                docker_executor_module,
                "generate_executor_name",
                return_value="generated-executor",
            ),
            patch.object(executor, "_create_new_container") as mock_create,
        ):
            result = executor.submit_executor(task)

        assert result["status"] == "success"
        assert result["executor_name"] == "generated-executor"
        assert result["executor_namespace"] == ""
        assert task["metadata"]["executor_name"] == "generated-executor"
        assert task["metadata"]["executor_namespace"] == ""
        mock_create.assert_called_once()

    def test_submit_executor_existing_container_no_ports(self, executor):
        """Test submitting executor to existing container with no ports"""
        task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_name": "existing-executor",
        }

        with (
            patch.object(
                executor,
                "get_container_status",
                return_value={"exists": True, "status": "running"},
            ),
            patch.object(
                executor,
                "wait_instance_ready",
                side_effect=RuntimeError(
                    "Container existing-executor exists but has no ports mapped"
                ),
            ),
        ):
            result = executor.submit_executor(task)

        assert result["status"] == "failed"
        assert "has no ports mapped" in result["error_msg"]

    @pytest.mark.parametrize("task_type", ["online", "validation"])
    @pytest.mark.parametrize(
        "base_image", [None, "127.0.0.1:1/wegent/recovery-missing"]
    )
    @patch("executor_manager.executors.docker.executor.build_callback_url")
    @patch.object(docker_executor_module, "generate_executor_name")
    def test_submit_executor_docker_error_keeps_credentials_private(
        self,
        mock_name,
        mock_callback,
        executor,
        sample_task,
        mock_subprocess,
        task_type,
        mocker,
        base_image,
    ):
        """Test submitting executor with Docker error"""
        mock_name.return_value = "new-executor"
        mock_callback.return_value = "http://callback.url"
        sample_task["type"] = task_type
        credential = "test-only-callback-secret"
        logger = mocker.patch.object(docker_executor_module, "logger")
        validation = mocker.patch.object(executor, "_report_validation_stage")
        mocker.patch.object(executor, "_should_enable_seccomp", return_value=True)
        mocker.patch.object(
            executor, "_get_base_image_from_task", return_value=base_image
        )
        mocker.patch.object(executor, "_ensure_executor_binary_updated")

        with patch.object(
            docker_executor_module,
            "generate_callback_token",
            return_value=credential,
        ):
            # Reset mock and simulate error
            mock_subprocess.run.reset_mock()
            mock_subprocess.run.side_effect = subprocess.CalledProcessError(
                1,
                ["docker", "run", "-e", f"EXECUTOR_CALLBACK_TOKEN={credential}"],
                stderr=f"Docker failed to pull image: {credential}",
            )

            result = executor.submit_executor(sample_task)

        assert result["status"] == "failed"
        image = base_image or sample_task["executor_image"]
        assert f"exited with status 1 (image {image})" in result["error_msg"]
        assert credential not in result["error_msg"]
        assert credential not in str(logger.mock_calls)
        if task_type == "validation":
            assert validation.call_args.kwargs["stage"] == "pulling_image"
            assert credential not in validation.call_args.kwargs["message"]
            assert credential not in validation.call_args.kwargs["error_message"]

    @pytest.mark.parametrize(
        "diagnostic, stage",
        [
            ("manifest for demo:v2 not found: manifest unknown", "image_not_found"),
            ("failed to resolve reference demo:v2: not found", "image_not_found"),
            (
                'failed to resolve reference "docker.io/library/demo:v2": '
                "docker.io/library/demo:v2: not found",
                "image_not_found",
            ),
            ("unexpected status: 403 Forbidden", "image_pull_denied"),
            (
                "pull access denied for demo, repository does not exist or may require authorization",
                "image_unavailable",
            ),
            ("Unable to find image 'demo:v2' locally\ni/o timeout", None),
        ],
    )
    def test_validation_reports_safe_registry_error(
        self, executor, mock_subprocess, sample_task, mocker, diagnostic, stage
    ):
        sample_task.update(type="validation", validation_params={"validation_id": "v1"})
        mocker.patch.object(
            executor, "_get_base_image_from_task", return_value="demo:v2"
        )
        mocker.patch.object(executor, "_ensure_executor_binary_updated")
        mocker.patch.object(
            executor, "_prepare_docker_command", return_value=["docker", "run"]
        )
        client = mocker.patch.object(
            docker_executor_module, "traced_sync_client"
        ).return_value.__enter__.return_value
        client.post.return_value.status_code = 200
        mock_subprocess.run.side_effect = subprocess.CalledProcessError(
            125, ["docker", "run"], stderr=f"{diagnostic} (private diagnostic)"
        )

        with pytest.raises(RuntimeError, match="exited with status 125"):
            executor.create_instance(sample_task, {"task_id": 123}, "executor-1")

        payload = client.post.call_args.kwargs["json"]
        assert payload["status"] == "completed" and payload["valid"] is False
        assert "private diagnostic" not in str(payload)
        if stage:
            assert payload["stage"] == stage
            assert "exited with status" not in payload["errorMessage"]
        else:
            assert "exited with status 125" in payload["errorMessage"]

    @pytest.mark.parametrize("options", [{}, {"timeout": 0.5}])
    def test_get_container_status_forwards_timeout(self, executor, mocker, options):
        lookup = mocker.patch.object(
            docker_executor_module,
            "get_container_status",
            return_value={"exists": True, "status": "exited"},
        )

        result = executor.get_container_status("test-container", **options)

        assert result == lookup.return_value
        lookup.assert_called_once_with("test-container", timeout=options.get("timeout"))

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_uses_running_container_when_task_ids_is_empty(
        self, mock_running_tasks, executor, mock_requests
    ):
        """Solo tasks remain cancellable when subtask_next_id is empty."""
        mock_running_tasks.return_value = {
            "status": "success",
            "task_ids": [],
            "containers": [
                {
                    "task_id": "6258",
                    "subtask_id": "8664",
                    "container_name": "wegent-task-admin-test",
                    "subtask_next_id": "",
                    "task_type": "online",
                }
            ],
        }
        mock_requests.post.return_value = MagicMock()

        with patch.object(executor, "_get_container_port", return_value=(10005, None)):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "success"
        mock_requests.post.assert_called_once_with(
            f"http://{docker_executor_module.DEFAULT_DOCKER_HOST}:10005"
            "/api/tasks/cancel?task_id=6258&subtask_id=8664",
            timeout=10,
        )

    @pytest.fixture
    def cancel_clock(self):
        """Make the cancel stop wait instant and observable."""
        clock = FakeCancelClock()
        with patch.object(docker_executor_module, "time", clock):
            yield clock

    @staticmethod
    def _cancel_task_with_dropped_connection(mock_running_tasks):
        """Arrange the running-task lookup used by the dropped-connection tests."""
        mock_running_tasks.return_value = {
            "status": "success",
            "task_ids": ["6258"],
            "containers": [
                {
                    "task_id": "6258",
                    "subtask_id": "8664",
                    "container_name": "wegent-task-admin-test",
                    "task_type": "online",
                }
            ],
        }

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_succeeds_when_container_is_gone(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """A container removed while the cancel is in flight is not a failure."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": False,
                    "status": "not_found",
                    "error_msg": None,
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "success"
        assert result["task_ids"] == ["6258"]
        assert result["containers"] == mock_running_tasks.return_value["containers"]
        assert "6258" in result["message"]

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_succeeds_when_container_exited(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """An exited container has nothing left running, so the cancel succeeded."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": True,
                    "status": "exited",
                    "exit_code": 0,
                    "error_msg": None,
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "success"
        assert result["task_ids"] == ["6258"]

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_fails_when_container_still_running(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """A running container that never stops before the deadline stays a failure."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": True,
                    "status": "running",
                    "error_msg": None,
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_waits_for_a_container_that_is_being_removed(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """A container killed by ``docker rm -f`` reports running for a moment."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )
        wait_seconds = docker_executor_module.CANCEL_STOP_WAIT_SECONDS
        poll_interval = docker_executor_module.CANCEL_STOP_POLL_SECONDS
        lookup_duration = poll_interval / 2
        statuses = iter(
            [
                {"exists": True, "status": "running", "error_msg": None},
                {"exists": True, "status": "running", "error_msg": None},
                {
                    "exists": True,
                    "status": "exited",
                    "exit_code": 137,
                    "error_msg": None,
                },
            ]
        )

        def inspect_status(*_args, **_kwargs) -> dict:
            cancel_clock.advance(lookup_duration)
            return next(statuses)

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor, "get_container_status", side_effect=inspect_status
            ) as mock_status,
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "success"
        assert result["task_ids"] == ["6258"]
        assert "6258" in result["message"]
        assert mock_status.call_args_list == [
            call(
                "wegent-task-admin-test",
                timeout=wait_seconds - i * (lookup_duration + poll_interval),
            )
            for i in range(3)
        ]
        assert cancel_clock.sleeps == [poll_interval, poll_interval]

    @pytest.mark.parametrize("remaining_fraction", [0, 0.5])
    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_fails_once_the_stop_wait_deadline_passes(
        self,
        mock_running_tasks,
        executor,
        mock_requests,
        cancel_clock,
        remaining_fraction,
    ):
        """A slow lookup leaves at most a partial sleep and no extra inspect."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )
        wait_seconds = docker_executor_module.CANCEL_STOP_WAIT_SECONDS
        remaining = remaining_fraction * docker_executor_module.CANCEL_STOP_POLL_SECONDS

        def inspect_status(*_args, **_kwargs) -> dict:
            cancel_clock.advance(wait_seconds - remaining)
            return {"exists": True, "status": "running", "error_msg": None}

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor, "get_container_status", side_effect=inspect_status
            ) as mock_status,
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")
        mock_status.assert_called_once_with(
            "wegent-task-admin-test", timeout=wait_seconds
        )
        assert cancel_clock.sleeps == ([remaining] if remaining else [])

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_stops_waiting_when_a_lookup_times_out(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """A timed-out inspect fails the cancel without another sleep or lookup."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )
        wait_seconds = docker_executor_module.CANCEL_STOP_WAIT_SECONDS
        poll_interval = docker_executor_module.CANCEL_STOP_POLL_SECONDS
        remaining = wait_seconds - poll_interval
        inspect_results = [
            MagicMock(returncode=0, stdout="running|false|0"),
            subprocess.TimeoutExpired(["docker", "inspect"], remaining),
        ]

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch("subprocess.run", side_effect=inspect_results) as mock_run,
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")
        assert [lookup.kwargs["timeout"] for lookup in mock_run.call_args_list] == [
            wait_seconds,
            remaining,
        ]
        assert cancel_clock.sleeps == [poll_interval]

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_fails_when_status_lookup_errors(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """An inconclusive first lookup keeps today's failed result immediately."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": False,
                    "status": "error",
                    "error_msg": "boom",
                },
            ) as mock_status,
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")
        assert mock_status.call_count == 1
        assert cancel_clock.sleeps == []

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_fails_when_container_is_paused(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """A paused container still holds its processes, so the run continues."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": True,
                    "status": "paused",
                    "error_msg": None,
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_fails_when_container_is_restarting(
        self, mock_running_tasks, executor, mock_requests, cancel_clock
    ):
        """A restarting container will run again, so it is not stopped."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": True,
                    "status": "restarting",
                    "error_msg": None,
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_fails_when_status_is_unknown(
        self, mock_running_tasks, executor, mock_requests
    ):
        """An unparsable inspect output is a failed lookup, not a stopped container."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": True,
                    "status": "unknown",
                    "error_msg": "Unexpected output format: x",
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "failed"
        assert result["error_msg"].startswith("Failed to communicate with executor")

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_succeeds_when_container_is_dead(
        self, mock_running_tasks, executor, mock_requests
    ):
        """A dead container has no processes left, so the cancel succeeded."""
        self._cancel_task_with_dropped_connection(mock_running_tasks)
        mock_requests.post.side_effect = requests.ConnectionError(
            "Remote end closed connection without response"
        )

        with (
            patch.object(executor, "_get_container_port", return_value=(10005, None)),
            patch.object(
                executor,
                "get_container_status",
                return_value={
                    "exists": True,
                    "status": "dead",
                    "error_msg": None,
                },
            ),
        ):
            result = executor.cancel_task(6258, 8664)

        assert result["status"] == "success"
        assert result["task_ids"] == ["6258"]
        assert "6258" in result["message"]

    def test_create_new_container_dispatches_initial_task_for_regular_tasks(
        self, executor, sample_task, mock_subprocess
    ):
        """Test new regular container dispatches the first request after startup."""
        status = {"executor_name": "new-executor"}
        task_info = executor._extract_task_info(sample_task)

        with (
            patch.object(
                docker_executor_module,
                "generate_callback_token",
                return_value="callback-token",
            ),
            patch(
                "executor_manager.services.sandbox.repository.get_sandbox_repository",
                return_value=MagicMock(
                    load_executor_callback_token=lambda *args, **kwargs: "callback-token"
                ),
            ),
            patch.object(
                executor,
                "_prepare_docker_command",
                return_value=["docker", "run", "dummy"],
            ),
            patch.object(
                executor, "_wait_for_container_ready", return_value=8080
            ) as mock_wait_ready,
            patch.object(
                executor.requests,
                "post",
                return_value=MagicMock(status_code=200),
            ) as mock_post,
            patch.object(executor, "register_task_for_heartbeat"),
        ):
            mock_subprocess.run.reset_mock()
            mock_subprocess.run.return_value = MagicMock(
                stdout="container-id\n", returncode=0
            )

            executor._create_new_container(sample_task, task_info, status)

            mock_wait_ready.assert_called_once_with("new-executor")
            dispatched_task = mock_dispatch.call_args.args[0]
            timing = dispatched_task["metadata"]["timing"]
            for key in (
                "instanceCreateStartedAt",
                "instanceCreateFinishedAt",
                "instanceReadyAt",
                "taskDispatchedAt",
                "provisionDurationMs",
                "createDurationMs",
                "waitReadyDurationMs",
                "dispatchDurationMs",
            ):
                assert key in timing
            assert "executor_callback_token" not in sample_task
            assert mock_dispatch.call_args.args[1:] == ("new-executor", 8080)

    def test_rejected_queued_turn_does_not_start_replacement(
        self, executor, sample_task, mocker
    ):
        task = {"metadata": {**sample_task, "executor_binding_token": "queued"}}
        bind = mocker.patch.object(
            docker_executor_module,
            "bind_executor_for_dispatch",
            side_effect=docker_executor_module.ObsoleteExecutorDispatch,
        )
        create = mocker.patch.object(executor, "create_instance")

        with pytest.raises(docker_executor_module.ObsoleteExecutorDispatch):
            executor._create_new_container(
                task,
                executor._extract_task_info(task),
                {"executor_name": "new-executor"},
            )

        bind.assert_called_once_with(task, "new-executor", "")
        create.assert_not_called()

    @pytest.mark.parametrize("task_type", ["online", "sandbox"])
    @pytest.mark.parametrize("nested_metadata", [False, True])
    def test_create_new_container_prepares_callback_token_before_creation(
        self, executor, sample_task, task_type, nested_metadata
    ):
        """The callback credential must be ready before the container command."""
        sample_task["type"] = task_type
        if nested_metadata:
            sample_task = {"metadata": sample_task}
        status = {"executor_name": "new-executor"}
        task_info = executor._extract_task_info(sample_task)

        with (
            patch.object(
                docker_executor_module,
                "generate_callback_token",
                return_value="callback-token",
            ) as mock_prepare,
            patch.object(executor, "create_instance") as mock_create,
            patch.object(executor, "wait_instance_ready", return_value={"port": 8080}),
            patch.object(executor, "dispatch_task_to_instance") as mock_dispatch,
        ):
            executor._create_new_container(sample_task, task_info, status)

        mock_prepare.assert_called_once_with()
        created_task = mock_create.call_args.args[0]
        startup_fields = created_task["metadata"] if nested_metadata else created_task
        request_fields = sample_task["metadata"] if nested_metadata else sample_task
        assert startup_fields["executor_callback_token"] == "callback-token"
        assert "executor_callback_token" not in request_fields
        assert mock_create.call_count == 1
        assert mock_dispatch.call_count == (0 if task_type == "sandbox" else 1)

    @pytest.mark.parametrize("delete_status", ["success", "not_found", "failed"])
    def test_sandbox_task_cleanup_preserves_the_regular_executor(
        self, executor, mocker, delete_status
    ):
        inventory = mocker.patch.object(
            docker_executor_module,
            "get_running_task_details",
            return_value={
                "status": "success",
                "containers": [
                    {
                        "container_name": "regular",
                        "container_id": "a" * 64,
                        "task_type": "online",
                    },
                    {
                        "container_name": "sandbox",
                        "container_id": "b" * 64,
                        "task_type": "sandbox",
                    },
                ],
            },
        )
        delete = mocker.patch.object(
            docker_executor_module,
            "delete_container",
            return_value={"status": delete_status},
        )
        repository = mocker.patch(
            "executor_manager.services.sandbox.repository.get_sandbox_repository"
        ).return_value

        result = executor.delete_executor_by_task_id("123", sandbox_only=True)

        inventory.assert_called_once_with(
            label_selector="task_id=123", include_stopped=True
        )
        delete.assert_called_once_with("b" * 64)
        assert result["status"] == delete_status
        assert result["deleted_containers"] == (
            ["sandbox"] if delete_status == "success" else []
        )
        assert result["absent_containers"] == (
            ["sandbox"] if delete_status == "not_found" else []
        )
        assert result["confirmed_container_ids"] == (
            {"sandbox": "b" * 64} if delete_status != "failed" else {}
        )
        repository.delete_executor_binding.assert_not_called()

    @pytest.mark.parametrize("task_type", ["validation", "sandbox"])
    @pytest.mark.parametrize("delete_status", ["success", "failed"])
    def test_callback_publication_failure_cleans_up_the_matching_binding(
        self,
        executor,
        sample_task,
        mocker,
        callback_repository,
        mock_subprocess,
        task_type,
        delete_status,
    ):
        sample_task["type"] = task_type
        callback_repository.save_executor_binding.return_value = False
        callback_repository.load_executor_binding_full.return_value = None
        mock_subprocess.run.return_value.stdout = "new-container-id"
        mocker.patch.object(
            docker_executor_module,
            "generate_callback_token",
            return_value="issued-token",
        )
        delete = mocker.patch.object(
            docker_executor_module,
            "delete_container",
            return_value={"status": delete_status},
        )
        validation = mocker.patch.object(executor, "_report_validation_stage")

        result = executor.submit_executor(sample_task)

        assert result["status"] == "failed"
        delete.assert_called_once_with("new-container-id")
        if delete_status == "success":
            callback_repository.delete_executor_binding.assert_called_once_with(
                sample_task["task_id"],
                expected_executor_name=result["executor_name"],
                expected_callback_token="issued-token",
                expected_container_id="new-container-id",
                sandbox=task_type == "sandbox",
            )
        else:
            callback_repository.delete_executor_binding.assert_not_called()
        if task_type == "validation":
            assert validation.call_args.kwargs["status"] == "failed"
            assert validation.call_args.kwargs["valid"] is False
        else:
            validation.assert_not_called()

    @pytest.mark.parametrize("same_container", [True, False])
    def test_uncertain_callback_publication_verifies_the_runtime(
        self, executor, sample_task, mocker, callback_repository, same_container
    ):
        sample_task["type"] = "sandbox"
        sample_task["executor_callback_token"] = "issued-token"
        callback_repository.save_executor_binding.return_value = False
        callback_repository.load_executor_binding_full.return_value = {
            "executor_name": "sandbox",
            "container_id": "new-id" if same_container else "other-id",
            "callback_token": "issued-token",
        }
        cleanup = mocker.patch.object(executor, "_cleanup_failed_start")

        if same_container:
            executor._publish_callback_binding(sample_task, "sandbox", "new-id")
            cleanup.assert_not_called()
        else:
            with pytest.raises(RuntimeError, match="Could not persist"):
                executor._publish_callback_binding(sample_task, "sandbox", "new-id")
            cleanup.assert_called_once_with(
                "new-id", 123, "sandbox", "issued-token", sandbox=True
            )
        callback_repository.load_executor_binding_full.assert_called_once_with(
            123, sandbox=True
        )

    def test_recreated_container_rotates_callback_token_after_docker_succeeds(
        self, executor, sample_task, mock_subprocess, callback_repository
    ):
        """The first runtime receives the callback credential at startup."""
        status = {"executor_name": "new-executor"}
        task_info = executor._extract_task_info(sample_task)

        with (
            patch.object(docker_executor_module, "build_callback_url") as mock_callback,
            patch.object(
                docker_executor_module,
                "generate_callback_token",
                side_effect=["callback-token", "unused-token", "replacement-token"],
            ),
            patch.object(executor, "_wait_for_container_ready", return_value=8080),
            patch.object(executor, "dispatch_task_to_instance"),
        ):
            mock_callback.return_value = "http://callback.url"
            mock_subprocess.run.reset_mock()
            mock_subprocess.run.return_value = MagicMock(
                stdout="container-id\n", returncode=0
            )

            executor._create_new_container(sample_task, task_info, status)

            command = mock_subprocess.run.call_args.args[0]
            assert "EXECUTOR_CALLBACK_TOKEN=callback-token" in command
            mock_subprocess.run.side_effect = subprocess.CalledProcessError(1, command)
            with pytest.raises(RuntimeError, match="exited with status 1"):
                executor._create_new_container(sample_task, task_info, status)
            callback_repository.save_executor_binding.assert_called_once()

            mock_subprocess.run.side_effect = None
            mock_subprocess.run.return_value.stdout = "replacement-container-id"
            executor._create_new_container(sample_task, task_info, status)

        assert callback_repository.save_executor_binding.call_args_list == [
            call(
                123,
                "new-executor",
                sandbox=False,
                callback_token="callback-token",
                container_id="container-id",
            ),
            call(
                123,
                "new-executor",
                sandbox=False,
                callback_token="replacement-token",
                container_id="replacement-container-id",
            ),
        ]

    def test_create_new_container_does_not_dispatch_for_sandbox(
        self, executor, mock_subprocess
    ):
        """Test sandbox container startup does not auto-dispatch first task."""
        sandbox_task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_image": "test/executor:latest",
            "type": "sandbox",
        }
        status = {"executor_name": "sandbox-executor"}
        task_info = executor._extract_task_info(sandbox_task)

        with (
            patch.object(
                docker_executor_module,
                "generate_callback_token",
                return_value="callback-token",
            ),
            patch.object(
                executor,
                "_prepare_docker_command",
                return_value=["docker", "run", "dummy"],
            ),
            patch.object(
                executor, "_dispatch_initial_task_to_new_container"
            ) as mock_dispatch,
            patch.object(executor, "_wait_for_container_ready") as mock_wait_ready,
            patch.object(executor, "register_task_for_heartbeat"),
        ):
            mock_subprocess.run.reset_mock()
            mock_subprocess.run.return_value = MagicMock(
                stdout="container-id\n", returncode=0
            )

            executor._create_new_container(sandbox_task, task_info, status)

            mock_wait_ready.assert_not_called()
            mock_dispatch.assert_not_called()

    def test_create_new_container_prepare_only_skips_initial_dispatch(self, executor):
        """Prepare-only regular tasks should create the container without dispatching."""
        prepare_task = {
            "task_id": 123,
            "subtask_id": 456,
            "user": {"name": "test_user"},
            "executor_image": "test/executor:latest",
            "type": "online",
            "prepare_only": True,
        }
        status = {"executor_name": "prepare-executor"}
        task_info = executor._extract_task_info(prepare_task)

        with (
            patch.object(
                docker_executor_module,
                "generate_callback_token",
                return_value="callback-token",
            ),
            patch.object(executor, "create_instance") as mock_create,
            patch.object(executor, "wait_instance_ready") as mock_wait_ready,
            patch.object(
                executor, "dispatch_task_to_instance"
            ) as mock_dispatch_task_to_instance,
        ):
            executor._create_new_container(prepare_task, task_info, status)

        assert "executor_callback_token" not in prepare_task
        mock_create.assert_called_once_with(
            {**prepare_task, "executor_callback_token": "callback-token"},
            task_info,
            "prepare-executor",
        )
        mock_wait_ready.assert_called_once_with("prepare-executor")
        mock_dispatch_task_to_instance.assert_not_called()
        timing = prepare_task["metadata"]["timing"]
        assert "taskDispatchedAt" not in timing
        assert "instanceReadyAt" in timing

    def test_existing_container_timing_omits_instance_creation(self, executor):
        """Reusing an executor records readiness and dispatch, not creation."""
        task = {
            "task_id": 123,
            "subtask_id": 456,
            "executor_image": "test/executor:latest",
            "executor_name": "existing-executor",
        }
        status = {"executor_name": "existing-executor"}

        with (
            patch.object(executor, "wait_instance_ready", return_value={"port": 8080}),
            patch.object(
                executor.requests,
                "post",
                return_value=MagicMock(status_code=200),
            ) as mock_post,
            patch.object(executor, "register_task_for_heartbeat"),
        ):
            executor._execute_in_existing_container(task, status)

        dispatched_task = mock_post.call_args.kwargs["json"]
        timing = dispatched_task["metadata"]["timing"]
        assert "instanceReadyAt" in timing
        assert "taskDispatchedAt" in timing
        assert "provisionDurationMs" in timing
        assert timing["dispatchDurationMs"] >= 0

    @pytest.mark.parametrize("delete_status", ["success", "failed"])
    def test_initial_dispatch_failure_revokes_only_the_removed_runtime(
        self, executor, sample_task, callback_repository, mocker, delete_status
    ):
        status = {"executor_name": "new-executor"}
        task_info = executor._extract_task_info(sample_task)
        mocker.patch.object(
            docker_executor_module,
            "generate_callback_token",
            return_value="issued-token",
        )
        mocker.patch.object(
            executor, "create_instance", return_value="new-container-id"
        )
        mocker.patch.object(
            executor, "wait_instance_ready", return_value={"port": 8080}
        )
        mocker.patch.object(
            executor,
            "dispatch_task_to_instance",
            side_effect=RuntimeError("dispatch failed"),
        )
        delete = mocker.patch.object(
            docker_executor_module,
            "delete_container",
            return_value={"status": delete_status},
        )

        with pytest.raises(RuntimeError, match="dispatch failed"):
            executor._create_new_container(sample_task, task_info, status)

        delete.assert_called_once_with("new-container-id")
        if delete_status == "success":
            callback_repository.delete_executor_binding.assert_called_once_with(
                123,
                expected_executor_name="new-executor",
                expected_callback_token="issued-token",
                expected_container_id="new-container-id",
                sandbox=False,
            )
        else:
            callback_repository.delete_executor_binding.assert_not_called()

    @patch.dict(os.environ, {"VALIDATION_KEEP_FAILED_CONTAINER": "true"}, clear=False)
    @patch("executor_manager.executors.docker.executor.delete_container")
    def test_create_new_container_keeps_validation_container_on_dispatch_failure(
        self, mock_delete_container, executor
    ):
        """Validation containers should be kept on startup failure when debug flag is enabled."""
        validation_task = {
            "task_id": 123,
            "subtask_id": 1,
            "user": {"name": "validator"},
            "executor_image": "test/executor:latest",
            "type": "validation",
            "bot": [{"base_image": "test/base:latest"}],
        }
        status = {"executor_name": "validation-executor"}
        task_info = executor._extract_task_info(validation_task)

        with (
            patch.object(
                docker_executor_module,
                "generate_callback_token",
                return_value="callback-token",
            ),
            patch.object(executor, "create_instance"),
            patch.object(
                executor,
                "wait_instance_ready",
                side_effect=RuntimeError("container not ready"),
            ),
        ):
            with pytest.raises(RuntimeError, match="container not ready"):
                executor._create_new_container(validation_task, task_info, status)

        timing = validation_task["metadata"]["timing"]
        assert "instanceCreateStartedAt" in timing
        assert "instanceCreateFinishedAt" in timing
        mock_delete_container.assert_not_called()

    @pytest.mark.parametrize(
        ("task_type", "keep_failed"),
        [("validation", False), ("validation", True), ("sandbox", False)],
    )
    def test_startup_exit_cleans_up_container_and_binding(
        self,
        executor,
        mock_subprocess,
        callback_repository,
        mocker,
        monkeypatch,
        task_type,
        keep_failed,
    ):
        monkeypatch.setenv(
            "VALIDATION_KEEP_FAILED_CONTAINER", "true" if keep_failed else "false"
        )
        task = {
            "task_id": 123,
            "subtask_id": 1,
            "type": task_type,
            "executor_callback_token": "issued-token",
            "executor_image": "test/executor:latest",
            "validation_params": {"validation_id": "vid-1"},
        }

        mock_subprocess.run.side_effect = [
            MagicMock(returncode=0, stdout="validation-container-id\n"),
            MagicMock(returncode=0, stdout="exited\n"),  # container status
            MagicMock(returncode=0, stdout="executor crashed: issued-token\n"),
            MagicMock(returncode=0, stdout="1\n"),  # exit code
        ]
        mocker.patch.object(executor, "_get_base_image_from_task", return_value="base")
        mocker.patch.object(executor, "_ensure_executor_binary_updated")
        mocker.patch.object(
            executor, "_prepare_docker_command", return_value=["docker", "run", "base"]
        )
        validation_report = mocker.patch.object(executor, "_report_validation_stage")
        mocker.patch.object(docker_executor_module.time, "sleep")
        delete = mocker.patch.object(
            docker_executor_module,
            "delete_container",
            return_value={"status": "success"},
        )

        with pytest.raises(RuntimeError, match="Container exited immediately") as error:
            executor.create_instance(
                task, executor._extract_task_info(task), "validation-executor"
            )
        assert "issued-token" not in str(error.value)
        for report in validation_report.call_args_list:
            assert "issued-token" not in report.kwargs["message"]
            assert "issued-token" not in report.kwargs.get("error_message", "")
        diagnostics = [call.args[0] for call in mock_subprocess.run.call_args_list[-3:]]
        assert [command[1] for command in diagnostics] == ["inspect", "logs", "inspect"]
        assert {command[-1] for command in diagnostics} == {"validation-container-id"}

        if keep_failed:
            delete.assert_not_called()
            callback_repository.delete_executor_binding.assert_not_called()
        else:
            delete.assert_called_once_with("validation-container-id")
            callback_repository.delete_executor_binding.assert_called_once_with(
                123,
                expected_executor_name="validation-executor",
                expected_callback_token="issued-token",
                expected_container_id="validation-container-id",
                sandbox=task_type == "sandbox",
            )

    @patch.dict(
        os.environ,
        {
            "EXECUTOR_READY_MAX_RETRIES": "2",
            "EXECUTOR_READY_INTERVAL": "0",
            "EXECUTOR_READY_SUCCESS_THRESHOLD": "1",
        },
        clear=False,
    )
    def test_wait_for_container_ready_success(self, executor):
        """Test wait_ready returns port when container is healthy."""
        with (
            patch.object(
                executor,
                "get_container_status",
                return_value={"exists": True, "status": "running"},
            ),
            patch.object(executor, "_get_container_port", return_value=(8081, None)),
            patch.object(executor, "_is_container_http_ready", return_value=True),
        ):
            port = executor._wait_for_container_ready("ready-container")

        assert port == 8081

    @patch.dict(
        os.environ,
        {
            "EXECUTOR_READY_MAX_RETRIES": "2",
            "EXECUTOR_READY_INTERVAL": "0",
            "EXECUTOR_READY_SUCCESS_THRESHOLD": "1",
        },
        clear=False,
    )
    def test_wait_for_container_ready_timeout(self, executor):
        """Test wait_ready raises timeout error when container never becomes ready."""
        with (
            patch.object(
                executor,
                "get_container_status",
                return_value={"exists": True, "status": "running"},
            ),
            patch.object(
                executor,
                "_get_container_port",
                return_value=(None, "container port not available"),
            ),
        ):
            with pytest.raises(RuntimeError, match="failed to become ready"):
                executor._wait_for_container_ready("not-ready-container")

    @patch.dict(
        os.environ,
        {
            "EXECUTOR_INITIAL_DISPATCH_MAX_RETRIES": "2",
            "EXECUTOR_INITIAL_DISPATCH_RETRY_INTERVAL": "0",
            "EXECUTOR_INITIAL_DISPATCH_TIMEOUT": "1",
        },
        clear=False,
    )
    def test_dispatch_retry_replaces_dispatch_boundaries_together(
        self, executor, sample_task
    ):
        """A retried dispatch keeps its boundary and duration from one attempt."""
        sample_task.setdefault("metadata", {})["timing"] = {
            "instanceReadyAt": 100,
            "taskDispatchedAt": 200,
            "dispatchDurationMs": 100,
        }

        executor._replace_timing(sample_task, taskDispatchedAt=500)

        timing = sample_task["metadata"]["timing"]
        assert timing["taskDispatchedAt"] == 500
        assert timing["dispatchDurationMs"] == 400

    def test_container_recreation_replaces_attempt_local_timing(
        self, executor, sample_task
    ):
        """A replacement container must not inherit the previous attempt's timing."""
        sample_task.setdefault("metadata", {})["timing"] = {
            "instanceCreateStartedAt": 100,
            "instanceCreateFinishedAt": 150,
            "instanceReadyAt": 200,
            "taskDispatchedAt": 300,
            "createDurationMs": 50,
            "waitReadyDurationMs": 50,
            "provisionDurationMs": 100,
            "dispatchDurationMs": 100,
        }

        executor._reset_attempt_timing(sample_task, instanceCreateStartedAt=1000)

        timing = sample_task["metadata"]["timing"]
        assert timing["instanceCreateStartedAt"] == 1000
        assert "instanceCreateFinishedAt" not in timing
        assert "instanceReadyAt" not in timing
        assert "taskDispatchedAt" not in timing
        assert "createDurationMs" not in timing
        assert "waitReadyDurationMs" not in timing
        assert "provisionDurationMs" not in timing
        assert "dispatchDurationMs" not in timing

    @patch.dict(
        os.environ,
        {
            "EXECUTOR_INITIAL_DISPATCH_MAX_RETRIES": "2",
            "EXECUTOR_INITIAL_DISPATCH_RETRY_INTERVAL": "0",
            "EXECUTOR_INITIAL_DISPATCH_TIMEOUT": "1",
        },
        clear=False,
    )
    def test_dispatch_initial_task_retries_then_succeeds(self, executor, sample_task):
        """Test initial dispatch retries on transient request errors."""
        success_response = MagicMock()
        success_response.status_code = 200

        with patch.object(
            executor,
            "_send_task_to_container",
            side_effect=[requests.RequestException("temporary"), success_response],
        ) as mock_send:
            executor._dispatch_initial_task_to_new_container(
                sample_task, "new-executor", 8080
            )

        assert mock_send.call_count == 2

    @patch.dict(
        os.environ,
        {
            "VALIDATION_INITIAL_DISPATCH_TIMEOUT": "60",
            "VALIDATION_INITIAL_DISPATCH_MAX_RETRIES": "1",
            "VALIDATION_INITIAL_DISPATCH_RETRY_INTERVAL": "0",
        },
        clear=False,
    )
    def test_dispatch_initial_task_uses_validation_specific_limits(self, executor):
        """Validation initial dispatch should use dedicated timeout/retry settings."""
        validation_task = {
            "task_id": 123,
            "subtask_id": 1,
            "type": "validation",
        }
        success_response = MagicMock()
        success_response.status_code = 200

        with patch.object(
            executor, "_send_task_to_container", return_value=success_response
        ) as mock_send:
            executor._dispatch_initial_task_to_new_container(
                validation_task, "validation-executor", 8080
            )

        mock_send.assert_called_once_with(
            validation_task, "host.docker.internal", 8080, timeout=60.0
        )

    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_delete_executor_success(self, mock_run, executor):
        """Test deleting executor successfully"""
        # Mock subprocess.run calls:
        # 1. resolve the owned container ID
        # 2. stop the container
        # 3. remove the container
        container_id = "a" * 64
        mock_run.side_effect = [
            MagicMock(stdout=f"test-executor|{container_id}\n", returncode=0),
            MagicMock(returncode=0),  # stop
            MagicMock(returncode=0),  # remove
        ]

        result = executor.delete_executor("test-executor")

        assert result["status"] == "success"
        assert [call.args[0] for call in mock_run.call_args_list[1:]] == [
            ["docker", "stop", "--", container_id],
            ["docker", "rm", "--", container_id],
        ]
        assert result["container_id"] == container_id

    @pytest.mark.parametrize(
        ("runtime_status", "expected"),
        [
            ("running", "unauthorized"),
            ("error", "failed"),
            ("unknown", "failed"),
            ("not_found", "not_found"),
        ],
    )
    def test_delete_executor_without_confirmed_ownership(
        self, executor, mocker, runtime_status, expected
    ):
        mocker.patch.object(
            docker_executor_module, "find_owned_container_id", return_value=None
        )
        mocker.patch.object(
            executor, "get_container_status", return_value={"status": runtime_status}
        )
        delete = mocker.patch.object(docker_executor_module, "delete_container")

        result = executor.delete_executor("test-executor")

        assert result["status"] == expected
        delete.assert_not_called()

    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_delete_executor_cannot_confirm_absence_after_inspect_timeout(
        self, mock_run, executor, mocker
    ):
        mocker.patch.object(
            docker_executor_module, "find_owned_container_id", return_value=None
        )
        mock_run.side_effect = subprocess.TimeoutExpired("docker inspect", 10)

        result = executor.delete_executor("test-executor")

        assert result["status"] == "failed"
        assert mock_run.call_args.kwargs["timeout"] == 10

    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_delete_executor_reports_failed_ownership_lookup(self, mock_run, executor):
        mock_run.side_effect = subprocess.TimeoutExpired("docker ps", 15)

        result = executor.delete_executor("test-executor")

        assert result["status"] == "failed"
        mock_run.assert_called_once()
        assert mock_run.call_args.kwargs["timeout"] == 15

    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_get_executor_count_success(self, mock_run, executor):
        """Test getting executor count successfully"""
        # Mock docker ps output with two running tasks
        mock_run.return_value = MagicMock(
            stdout="123|456|789|online|container1\n124|457|790|online|container2\n",
            returncode=0,
        )

        result = executor.get_executor_count()

        assert result["status"] == "success"
        assert result["running"] == 2
        assert "123" in result["task_ids"]
        assert "124" in result["task_ids"]

    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_get_executor_count_with_label_selector(self, mock_run, executor):
        """Test getting executor count with label selector"""
        # Mock docker ps output with one running task
        mock_run.return_value = MagicMock(
            stdout="123|456|789|online|container1\n", returncode=0
        )

        result = executor.get_executor_count(label_selector="task_id=123")

        assert result["status"] == "success"
        assert result["running"] == 1
        assert "123" in result["task_ids"]

    @patch("executor_manager.executors.docker.utils.subprocess.run")
    def test_get_current_task_ids_success(self, mock_run, executor):
        """Test getting current task IDs successfully"""
        # Mock docker ps output
        mock_run.return_value = MagicMock(
            stdout="123|1|789|online|container1\n456|2|790|online|container2\n",
            returncode=0,
        )

        result = executor.get_current_task_ids()

        assert result["status"] == "success"
        assert "123" in result["task_ids"]
        assert "456" in result["task_ids"]
        assert len(result["containers"]) == 2

    @patch.object(docker_executor_module, "get_running_task_details")
    def test_cancel_task_uses_container_details_when_task_ids_empty(
        self, mock_get_running_task_details, executor
    ):
        """Cancel should use matching container details even when task_ids is empty."""
        mock_get_running_task_details.return_value = {
            "status": "success",
            "task_ids": [],
            "containers": [
                {
                    "task_id": "6296",
                    "subtask_id": "8754",
                    "container_name": "wegent-task-admin-fe182dcc899e086",
                    "subtask_next_id": "",
                    "task_type": "online",
                }
            ],
        }
        executor.requests.post.return_value = MagicMock(
            raise_for_status=MagicMock(),
        )

        with patch.object(executor, "_get_container_port", return_value=(10000, None)):
            result = executor.cancel_task(6296)

        assert result["status"] == "success"
        executor.requests.post.assert_called_once_with(
            f"http://{docker_executor_module.DEFAULT_DOCKER_HOST}:10000/api/tasks/cancel?task_id=6296",
            timeout=10,
        )

    def test_call_callback_success(self, executor):
        """Test calling callback successfully"""
        mock_callback = MagicMock()

        executor._call_callback(
            mock_callback,
            task_id=123,
            subtask_id=456,
            executor_name="test-executor",
            progress=50,
            status=TaskStatus.RUNNING.value,
        )

        mock_callback.assert_called_once_with(
            task_id=123,
            subtask_id=456,
            executor_name="test-executor",
            progress=50,
            status=TaskStatus.RUNNING.value,
            error_message=None,
            result=None,
        )

    def test_call_callback_none(self, executor):
        """Test calling callback when callback is None"""
        # Should not raise any exception
        executor._call_callback(
            None,
            task_id=123,
            subtask_id=456,
            executor_name="test-executor",
            progress=50,
            status=TaskStatus.RUNNING.value,
        )

    def test_call_callback_error(self, executor):
        """Test calling callback with error"""
        mock_callback = MagicMock()
        mock_callback.side_effect = Exception("Callback error")

        # Should not raise exception, just log it
        executor._call_callback(
            mock_callback,
            task_id=123,
            subtask_id=456,
            executor_name="test-executor",
            progress=50,
            status=TaskStatus.RUNNING.value,
        )


class TestPackageQualifiedImports:
    """Ensure executor_manager modules do not depend on bare sibling imports."""

    def test_no_unqualified_internal_imports(self):
        import ast
        from pathlib import Path

        em_root = Path(__file__).resolve().parents[2]
        bare_roots = {
            "clients",
            "common",
            "config",
            "executors",
            "models",
            "routers",
            "services",
            "tasks",
            "utils",
        }
        offenders = []
        for py_file in sorted(em_root.rglob("*.py")):
            if "tests" in py_file.relative_to(em_root).parts:
                continue
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    top = node.module.split(".", 1)[0]
                    if top in bare_roots:
                        offenders.append(
                            f"{py_file.relative_to(em_root)}:{node.lineno}:{node.module}"
                        )
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".", 1)[0]
                        if top in bare_roots:
                            offenders.append(
                                f"{py_file.relative_to(em_root)}:{node.lineno}:{alias.name}"
                            )
        assert offenders == []

    def test_ensure_executor_binary_uses_package_import(self, mocker):
        from executor_manager.executors.docker.executor import DockerExecutor

        mock_extract = mocker.patch(
            "executor_manager.executors.docker.binary_extractor.extract_executor_binary",
            return_value=True,
        )
        docker_executor = DockerExecutor.__new__(DockerExecutor)
        docker_executor._ensure_executor_binary_updated("example/executor:latest")
        mock_extract.assert_called_once_with()
