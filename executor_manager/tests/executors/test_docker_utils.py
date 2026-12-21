# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
import subprocess
from unittest.mock import MagicMock, patch

import pytest

from executor_manager.executors.docker.utils import (
    build_callback_url,
    check_container_ownership,
    count_running_containers,
    delete_container,
    get_container_ports,
    get_container_status,
    get_running_task_details,
)


class TestDockerUtils:
    """Test cases for Docker utility functions"""

    def test_build_callback_url_from_task(self):
        """Test building callback URL from task"""
        task = {"callback_url": "http://custom.callback.url"}
        url = build_callback_url(task)
        assert url == "http://custom.callback.url"

    @patch.dict("os.environ", {"CALLBACK_URL": "http://env.callback.url"}, clear=False)
    def test_build_callback_url_from_env(self):
        """Test building callback URL from environment variable"""
        task = {}
        url = build_callback_url(task)
        assert url == "http://env.callback.url"

    @pytest.mark.parametrize(
        ("docker_env", "expected"),
        [
            ({}, "http://localhost:8001/executor-manager/callback"),
            (
                {"CALLBACK_HOST": "http://192.168.1.100:8001"},
                "http://192.168.1.100:8001/executor-manager/callback",
            ),
            (
                {
                    "CALLBACK_HOST": "http://192.168.1.100:8001",
                    "CALLBACK_URL": "http://docker-manager/executor-manager/callback",
                },
                "http://docker-manager/executor-manager/callback",
            ),
        ],
    )
    def test_credentialed_callback_uses_docker_address(self, docker_env, expected):
        task = {
            "metadata": {
                "task_id": 42,
                "callback_url": "http://custom.callback.url",
                "executor_callback_token": "test-credential",
            }
        }
        manager_url = "http://localhost:8001/executor-manager/callback"
        with patch.dict(
            "os.environ",
            {"EXECUTOR_MANAGER_CALLBACK_URL": manager_url, **docker_env},
            clear=True,
        ):
            assert build_callback_url(task) == expected

    @patch.dict(
        "os.environ",
        {"CALLBACK_HOST": "192.168.1.100", "CALLBACK_PORT": "9090"},
        clear=False,
    )
    @patch("executor_manager.executors.docker.utils.get_host_ip")
    def test_build_callback_url_from_host_and_port(self, mock_get_ip):
        """Test building callback URL from host and port"""
        mock_get_ip.return_value = "192.168.1.100"
        task = {}
        url = build_callback_url(task)
        assert "192.168.1.100:9090" in url
        assert "/executor-manager/callback" in url

    @patch.dict(
        "os.environ",
        {"CALLBACK_HOST": "example.com", "CALLBACK_PORT": "8080"},
        clear=False,
    )
    @patch("executor_manager.executors.docker.utils.get_host_ip")
    @patch("executor_manager.executors.docker.utils.is_ip_address")
    def test_build_callback_url_with_domain(self, mock_is_ip, mock_get_ip):
        """Test building callback URL with domain name"""
        mock_get_ip.return_value = "example.com"
        mock_is_ip.return_value = False
        task = {}
        url = build_callback_url(task)
        assert "example.com" in url
        assert "/executor-manager/callback" in url

    @patch("subprocess.run")
    def test_check_container_ownership_true(self, mock_run):
        """Test checking container ownership when owned"""
        mock_run.return_value = MagicMock(
            stdout=f"test-container|{'a' * 64}\n", returncode=0
        )
        result = check_container_ownership("test-container")
        assert result is True

    @pytest.mark.parametrize(
        "stdout", ["", f"test-container-copy|{'a' * 64}\n", "test-container|partial\n"]
    )
    @patch("subprocess.run")
    def test_check_container_ownership_false(self, mock_run, stdout):
        """Ownership requires an exact container name."""
        mock_run.return_value = MagicMock(stdout=stdout, returncode=0)
        result = check_container_ownership("test-container")
        assert result is False

    @patch("subprocess.run")
    def test_check_container_ownership_error(self, mock_run):
        """Test checking container ownership with error"""
        mock_run.side_effect = subprocess.CalledProcessError(
            1, "docker", stderr="error"
        )
        result = check_container_ownership("test-container")
        assert result is False

    @patch("subprocess.run")
    def test_delete_container_success(self, mock_run):
        """Test deleting container successfully"""
        mock_run.return_value = MagicMock(returncode=0)
        result = delete_container("test-container")
        assert result["status"] == "success"
        assert [call.args[0] for call in mock_run.call_args_list] == [
            ["docker", "stop", "--", "test-container"],
            ["docker", "rm", "--", "test-container"],
        ]

    @pytest.mark.parametrize(
        ("inspect_error", "status"),
        [
            ("Error: No such object: test-container", "not_found"),
            ("API unavailable", "failed"),
        ],
    )
    @patch("subprocess.run")
    def test_delete_container_error(self, mock_run, inspect_error, status):
        """A delete failure is conclusive only when Docker confirms absence."""
        mock_run.side_effect = [
            MagicMock(returncode=1),
            subprocess.CalledProcessError(1, "docker", stderr="error"),
            MagicMock(returncode=1, stderr=inspect_error),
        ]
        result = delete_container("test-container")
        assert result["status"] == status
        if status == "failed":
            assert "error" in result["error_msg"]

    @patch("subprocess.run")
    def test_delete_retry_confirms_absence_by_full_container_id(self, mock_run):
        container_id = "a" * 64
        mock_run.side_effect = [
            MagicMock(returncode=1),
            subprocess.CalledProcessError(1, "docker", stderr="container missing"),
            MagicMock(stdout="", returncode=0),
        ]

        assert delete_container(container_id)["status"] == "not_found"
        assert mock_run.call_args.args[0] == [
            "docker",
            "ps",
            "-aq",
            "--no-trunc",
            "--filter",
            f"id={container_id}",
        ]

    @patch("subprocess.run")
    def test_get_container_status_returns_error_on_timeout(self, mock_run):
        timeout = 0.5
        command = [
            "docker",
            "inspect",
            "--format",
            "{{.State.Status}}|{{.State.OOMKilled}}|{{.State.ExitCode}}",
            "test-container",
        ]
        mock_run.side_effect = subprocess.TimeoutExpired(
            command, timeout, stderr=b"Error: No such object: test-container"
        )

        result = get_container_status("test-container", timeout=timeout)

        mock_run.assert_called_once_with(
            command, capture_output=True, text=True, timeout=timeout
        )
        assert result == {
            "exists": False,
            "status": "error",
            "oom_killed": False,
            "exit_code": -1,
            "error_msg": "Docker inspect timed out after 0.5 seconds",
        }

    @pytest.mark.parametrize("use_full_id", [False, True])
    @patch("subprocess.run")
    def test_get_container_ports_success(self, mock_run, use_full_id: bool):
        """Resolve ports for the exact owned container even with a similar name."""
        container_id = "a" * 64
        mock_run.side_effect = [
            MagicMock(
                stdout=f"test-container-other|{'b' * 64}\ntest-container|{container_id}\n",
                returncode=0,
            ),
            MagicMock(stdout="0.0.0.0:8080->8080/tcp\n", returncode=0),  # get ports
        ]
        result = get_container_ports(container_id if use_full_id else "test-container")
        expected_filter = f"id={container_id}" if use_full_id else "name=test-container"
        assert expected_filter in mock_run.call_args_list[0].args[0]
        assert f"id={container_id}" in mock_run.call_args.args[0]
        assert result["status"] == "success"
        assert len(result["ports"]) == 1
        assert result["ports"][0]["host_port"] == 8080
        assert result["ports"][0]["container_port"] == 8080
        assert result["ports"][0]["protocol"] == "tcp"

    @patch("subprocess.run")
    def test_get_container_ports_by_full_id_rejects_another_container(self, mock_run):
        container_id = "a" * 64
        mock_run.return_value = MagicMock(
            stdout=f"real-name|{'b' * 64}\n", returncode=0
        )

        result = get_container_ports(container_id)

        assert result["status"] == "failed"
        assert f"id={container_id}" in mock_run.call_args.args[0]
        mock_run.assert_called_once()

    @patch("subprocess.run")
    def test_get_container_ports_not_owned(self, mock_run):
        """Test getting container ports when not owned"""
        mock_run.return_value = MagicMock(
            stdout=f"test-container-other|{'b' * 64}\n", returncode=0
        )
        result = get_container_ports("test-container")
        assert result["status"] == "failed"
        assert "not found or not owned" in result["error_msg"]

    @patch("subprocess.run")
    def test_count_running_containers_success(self, mock_run):
        """Test counting running containers successfully"""
        mock_run.return_value = MagicMock(
            stdout="container1\ncontainer2\ncontainer3\n", returncode=0
        )
        result = count_running_containers()
        assert result["status"] == "success"
        assert result["count"] == 3

    @patch("subprocess.run")
    def test_count_running_containers_with_label_selector(self, mock_run):
        """Test counting running containers with label selector"""
        mock_run.return_value = MagicMock(stdout="container1\n", returncode=0)
        result = count_running_containers(label_selector="task_id=123")
        assert result["status"] == "success"
        assert result["count"] == 1

    @patch("subprocess.run")
    def test_count_running_containers_error(self, mock_run):
        """Test counting running containers with error"""
        mock_run.side_effect = Exception("Docker error")
        result = count_running_containers()
        assert result["status"] == "failed"
        assert result["count"] == 0

    @patch("subprocess.run")
    def test_get_running_task_details_success(self, mock_run):
        """Test getting running task details successfully"""
        mock_run.return_value = MagicMock(
            stdout="123|456|789|online|container1\n124|457||online|container2\n",
            returncode=0,
        )
        result = get_running_task_details()
        assert result["status"] == "success"
        assert "123" in result["task_ids"]
        assert "124" not in result["task_ids"]  # Has empty subtask_next_id
        assert len(result["containers"]) == 2

    @patch("subprocess.run")
    def test_get_running_task_details_with_label_selector(self, mock_run):
        """Test getting running task details with label selector"""
        mock_run.return_value = MagicMock(
            stdout="123|456|789|online|container1\n", returncode=0
        )
        result = get_running_task_details(label_selector="task_id=123")
        assert result["status"] == "success"
        assert len(result["task_ids"]) == 1

    @patch("subprocess.run")
    def test_get_running_task_details_empty(self, mock_run):
        """Test getting running task details when no containers"""
        mock_run.return_value = MagicMock(stdout="", returncode=0)
        result = get_running_task_details()
        assert result["status"] == "success"
        assert len(result["task_ids"]) == 0
        assert len(result["containers"]) == 0

    @pytest.mark.parametrize("container_id", ["a" * 64, ""])
    @patch("subprocess.run")
    def test_cleanup_inventory_requires_full_container_id(self, mock_run, container_id):
        requested_id = "a" * 64
        mock_run.return_value = MagicMock(
            stdout=f"123|456|789|sandbox|container1|{container_id}\n", returncode=0
        )

        result = get_running_task_details(
            label_selector="task_id=123",
            include_stopped=True,
            container_id=requested_id,
        )

        assert "--no-trunc" in mock_run.call_args.args[0]
        assert f"id={requested_id}" in mock_run.call_args.args[0]
        assert mock_run.call_args.args[0][-1].endswith("|{{.ID}}")
        if container_id:
            assert result["status"] == "success"
            assert result["containers"][0]["container_id"] == container_id
            assert result["containers"][0]["task_type"] == "sandbox"
        else:
            assert result["status"] == "failed"

    @patch("subprocess.run")
    def test_get_running_task_details_error(self, mock_run):
        """Test getting running task details with error"""
        mock_run.side_effect = Exception("Docker error")
        result = get_running_task_details()
        assert result["status"] == "failed"
        assert len(result["task_ids"]) == 0

    @patch("subprocess.run")
    def test_get_running_task_details_multiple_containers_same_task(self, mock_run):
        """Test getting running task details with multiple containers for same task"""
        mock_run.return_value = MagicMock(
            stdout="123|456|789|online|container1\n123|457|790|online|container2\n",
            returncode=0,
        )
        result = get_running_task_details()
        assert result["status"] == "success"
        assert "123" in result["task_ids"]
        assert len(result["containers"]) == 2

    @patch("subprocess.run")
    def test_get_running_task_details_task_completed(self, mock_run):
        """Test getting running task details with completed task"""
        # Task 123 has one container with empty subtask_next_id (completed)
        mock_run.return_value = MagicMock(
            stdout="123|456||online|container1\n124|457|789|online|container2\n",
            returncode=0,
        )
        result = get_running_task_details()
        assert result["status"] == "success"
        assert "123" not in result["task_ids"]  # Task 123 is completed
        assert "124" in result["task_ids"]  # Task 124 is still running


@pytest.mark.asyncio
async def test_running_docker_callback_renewal_recovers_only_owned_runtime(mocker):
    from executor_manager.executors.docker import utils

    token = "a" * 64
    container_id = "b" * 64
    repository = mocker.patch(
        "executor_manager.services.sandbox.repository.get_sandbox_repository"
    ).return_value
    repository.renew_docker_callback_bindings = mocker.AsyncMock()
    listing = mocker.Mock(returncode=0)
    listing.communicate = mocker.AsyncMock(
        return_value=(
            b"active-id sandbox-id old-sandbox-id validation-id "
            b"exited-id foreign-id legacy-id",
            None,
        )
    )
    inspection = mocker.Mock(returncode=1)
    inspection.communicate = mocker.AsyncMock(
        return_value=(
            "\n".join(
                [
                    f'true {container_id} /active executor_manager 42 ["EXECUTOR_CALLBACK_TOKEN={token}", "EXECUTOR_CALLBACK_SCOPE=task", "HEARTBEAT_TYPE=sandbox"]',
                    f'true {container_id} /sandbox executor_manager 42 ["EXECUTOR_CALLBACK_TOKEN={token}", "EXECUTOR_CALLBACK_SCOPE=sandbox"]',
                    f'true {container_id} /old-sandbox executor_manager 46 ["EXECUTOR_CALLBACK_TOKEN={token}", "HEARTBEAT_TYPE=sandbox"]',
                    f'true {container_id} /validation executor_manager -47 ["EXECUTOR_CALLBACK_TOKEN={token}", "EXECUTOR_CALLBACK_SCOPE=task"]',
                    f'false {container_id} /exited executor_manager 43 ["EXECUTOR_CALLBACK_TOKEN={token}"]',
                    f'true {container_id} /foreign other-owner 44 ["EXECUTOR_CALLBACK_TOKEN={token}"]',
                    f'true {container_id} /legacy executor_manager 45 ["OTHER=true"]',
                ]
            ).encode(),
            None,
        )
    )
    docker = mocker.patch.object(
        utils.asyncio, "create_subprocess_exec", side_effect=[listing, inspection]
    )

    await utils.renew_running_docker_callback_bindings()

    assert "label=owner=executor_manager" in docker.call_args_list[0].args
    repository.renew_docker_callback_bindings.assert_awaited_once_with(
        [
            (42, "active", token, container_id, False),
            (42, "sandbox", token, container_id, True),
            (46, "old-sandbox", token, container_id, True),
            (-47, "validation", token, container_id, False),
        ]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("stalled_phase", ["inventory", "inspection", "redis"])
async def test_short_lease_renewal_cancels_a_stalled_pass(mocker, stalled_phase):
    from executor_manager.executors.docker import utils

    async def stall(*_args):
        await asyncio.Event().wait()

    async def stall_until_killed():
        if not stalled.kill.called:
            await stall()
        return b"", None

    token = "a" * 64
    container_id = "b" * 64
    listing = mocker.Mock(returncode=0)
    listing.communicate = mocker.AsyncMock(return_value=(b"runtime", None))
    inspection = mocker.Mock(returncode=0)
    inspection.communicate = mocker.AsyncMock(
        return_value=(
            f'true {container_id} /runtime executor_manager 42 ["EXECUTOR_CALLBACK_TOKEN={token}"]'.encode(),
            None,
        )
    )
    repository = mocker.patch(
        "executor_manager.services.sandbox.repository.get_sandbox_repository"
    ).return_value
    repository.renew_docker_callback_bindings = mocker.AsyncMock()
    if stalled_phase != "redis":
        stalled = mocker.Mock()
        stalled.communicate = mocker.AsyncMock(side_effect=stall_until_killed)
        commands = [stalled, listing, inspection]
        if stalled_phase == "inspection":
            commands.insert(0, listing)
    else:
        repository.renew_docker_callback_bindings.side_effect = stall
        commands = [listing, inspection, listing, inspection]
    mocker.patch.object(utils.asyncio, "create_subprocess_exec", side_effect=commands)
    config = mocker.patch.object(utils, "get_config").return_value
    config.executor.executor_binding_ttl = 1

    await asyncio.wait_for(utils.renew_running_docker_callback_bindings(), 1)

    if stalled_phase != "redis":
        stalled.kill.assert_called_once()
        assert stalled.communicate.await_count == 2
    else:
        assert repository.renew_docker_callback_bindings.await_count == 1
        repository.renew_docker_callback_bindings.side_effect = None

    await asyncio.wait_for(utils.renew_running_docker_callback_bindings(), 1)

    repository.renew_docker_callback_bindings.assert_awaited_with(
        [(42, "runtime", token, container_id, False)]
    )
