#!/usr/bin/env python

# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# -*- coding: utf-8 -*-

"""
Docker executor for running tasks in Docker containers.

Uses unified ExecutionRequest from shared.models.execution.
"""

import os
import re
import subprocess
import time
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

import httpx
import requests
from redis.exceptions import RedisError

from executor_manager.clients.executor_binding import (
    BINDING_TOKEN,
    CALLBACK_TOKEN,
    ObsoleteExecutorDispatch,
    bind_executor_for_dispatch,
    generate_callback_token,
)
from executor_manager.config.config import EXECUTOR_ENV, PORT_RANGE_MAX, PORT_RANGE_MIN
from executor_manager.executors.base import Executor
from executor_manager.executors.docker.constants import (
    CONTAINER_OWNER,
    DEFAULT_API_ENDPOINT,
    DEFAULT_DOCKER_HOST,
    DEFAULT_LOCALE,
    DEFAULT_PROGRESS_COMPLETE,
    DEFAULT_PROGRESS_RUNNING,
    DEFAULT_RUNTIME_PORT,
    DEFAULT_TASK_ID,
    DEFAULT_TIMEZONE,
    DOCKER_SOCKET_PATH,
    WORKSPACE_MOUNT_PATH,
)
from executor_manager.executors.docker.utils import (
    build_callback_url,
    delete_container,
    find_owned_container_id,
    get_container_ports,
    get_container_status,
    get_running_task_details,
    inspect_reports_missing_container,
    renew_running_docker_callback_bindings,
    validation_pull_failure,
)
from executor_manager.utils.executor_info import attach_executor_info
from executor_manager.utils.executor_name import generate_executor_name
from shared.logger import setup_logger
from shared.models.execution import ExecutionRequest
from shared.models.openai_converter import get_metadata_field
from shared.status import TaskStatus
from shared.telemetry.config import get_otel_config
from shared.utils.http_client import traced_session, traced_sync_client
from shared.utils.task_identity import build_task_identity_env

logger = setup_logger(__name__)

#: Container states in which nothing is left running for a task. ``paused``
#: and ``restarting`` are deliberately absent: a paused container still holds
#: its processes, a restarting one runs again, and an unrecognised state must
#: never be read as stopped.
STOPPED_CONTAINER_STATUSES = frozenset({"exited", "dead", "removing", "created"})

#: A container being removed still reports ``running`` for a moment after
#: ``docker rm -f`` sends SIGKILL, so a cancel whose request drops with the
#: connection waits briefly for Docker to mark the container stopped.
CANCEL_STOP_WAIT_SECONDS = 3.0
CANCEL_STOP_POLL_SECONDS = 0.25
DOCKER_INSPECT_TIMEOUT_SECONDS = 10


class DockerContainerNameConflict(RuntimeError):
    """Docker rejected creation because the requested name is in use."""


def _record_stage_durations(timing: Dict[str, Any], boundaries: Dict[str, int]) -> None:
    """Derive same-clock durations from adjacent observed boundaries."""
    timing.update(_stage_durations(timing, boundaries))


def _stage_durations(
    timing: Dict[str, Any], boundaries: Dict[str, int]
) -> Dict[str, int]:
    """Return same-clock stage durations available from observed boundaries."""
    durations: Dict[str, int] = {}

    def set_duration(key: str, start: Any, end: Any) -> None:
        value = _duration(start, end)
        if value is not None:
            durations.setdefault(key, value)

    def boundary(*names: str) -> Any:
        for name in names:
            value = boundaries.get(name, timing.get(name))
            if value is not None:
                return value
        return None

    set_duration("queueDurationMs", timing.get("enqueuedAt"), timing.get("dequeuedAt"))
    environment_start = boundary(
        "dequeuedAt", "instanceCreateStartedAt", "instanceReadyAt"
    )
    set_duration(
        "provisionDurationMs",
        environment_start,
        boundary("taskDispatchedAt"),
    )
    set_duration(
        "createDurationMs",
        boundary("instanceCreateStartedAt"),
        timing.get("instanceCreateFinishedAt"),
    )
    set_duration(
        "waitReadyDurationMs",
        timing.get("instanceCreateFinishedAt"),
        boundary("instanceReadyAt"),
    )
    set_duration(
        "dispatchDurationMs",
        boundary("instanceReadyAt"),
        boundary("taskDispatchedAt"),
    )
    return durations


def _duration(start: Any, end: Any) -> Optional[int]:
    if not isinstance(start, (int, float)) or not isinstance(end, (int, float)):
        return None
    if end < start:
        return None
    return int(end - start)


def _current_epoch_ms() -> int:
    """Return the current epoch time in milliseconds."""
    return int(time.time() * 1000)


class DockerExecutor(Executor):
    """Docker executor for running tasks in Docker containers"""

    async def renew_callback_bindings(self) -> None:
        await renew_running_docker_callback_bindings()

    def __init__(self, subprocess_module=subprocess, requests_module=None):
        """
        Initialize Docker executor with dependency injection for better testability

        Args:
            subprocess_module: Module for subprocess operations (default: subprocess)
            requests_module: HTTP session for requests (default: traced_session with auto trace context)
        """
        self.subprocess = subprocess_module
        self.requests = requests_module or traced_session()

        # Check if Docker is available
        self._check_docker_availability()

    def _check_docker_availability(self) -> None:
        """Check if Docker is available on the system"""
        try:
            self.subprocess.run(
                ["docker", "--version"], check=True, capture_output=True
            )
            logger.info("Docker is available")
        except (subprocess.SubprocessError, FileNotFoundError) as e:
            logger.error(f"Docker is not available: {e}")
            raise RuntimeError("Docker is not available")

    def _should_enable_seccomp(self) -> bool:
        """
        Detect if seccomp should be enabled based on kernel version or configuration.

        Older kernels (< 4.0, such as CentOS 7's 3.10) may have compatibility
        issues with Docker's default seccomp profile, causing EPERM errors.

        Returns:
            bool: True if seccomp should be enabled (default Docker behavior)
        """
        # Check environment variable override first
        env_enable = os.getenv("ENABLE_SECCOMP", "").lower()
        if env_enable == "true":
            logger.info("Seccomp will be enabled via ENABLE_SECCOMP=true env var")
            return True
        elif env_enable == "false":
            logger.info("Seccomp will be disabled via ENABLE_SECCOMP=false env var")
            return False

        # Auto-detect based on kernel version (when env var is empty)
        try:
            result = self.subprocess.run(
                ["uname", "-r"], capture_output=True, text=True, timeout=5, check=True
            )
            kernel_version = result.stdout.strip()

            # Parse kernel version (e.g., "3.10.0-1160.el7.x86_64")
            version_parts = kernel_version.split(".")
            if len(version_parts) >= 2:
                try:
                    major_version = int(version_parts[0])
                    minor_version = int(version_parts[1].split("-")[0])

                    # Disable seccomp for kernels < 4.0 (compatibility)
                    if major_version < 4:
                        logger.info(
                            f"Detected kernel {kernel_version} (< 4.0), "
                            "will disable seccomp for compatibility"
                        )
                        return False
                    else:
                        logger.debug(
                            f"Detected kernel {kernel_version} (>= 4.0), "
                            "seccomp will remain enabled"
                        )
                        return True
                except ValueError as e:
                    logger.warning(
                        f"Failed to parse kernel version '{kernel_version}': {e}"
                    )

        except Exception as e:
            logger.warning(f"Failed to detect kernel version: {e}")

        # Default: enable seccomp for security
        return True

    def submit_executor(
        self,
        task: Union[Dict[str, Any], ExecutionRequest],
        callback: Optional[callable] = None,
        *,
        sandbox_recovery_name: str | None = None,
    ) -> Dict[str, Any]:
        """
        Submit a Docker container for the given task.

        Args:
            task: Task information as dict or ExecutionRequest.
            callback: Optional callback function.
            sandbox_recovery_name: Container name from the task's Docker binding.

        Returns:
            Dict[str, Any]: Submission result with unified structure.
        """
        # Convert ExecutionRequest to dict for internal processing
        task_dict = task.to_dict() if isinstance(task, ExecutionRequest) else task

        # Extract basic task information to avoid repeated retrieval
        task_info = self._extract_task_info(task_dict)
        task_id = task_info["task_id"]
        subtask_id = task_info["subtask_id"]
        user_name = task_info["user_name"]
        executor_name = task_info["executor_name"]

        # Check if this is a validation task (validation tasks use negative task_id)
        is_validation_task = get_metadata_field(task_dict, "type") == "validation"
        # Check if this is a Sandbox task (internal tasks with callback routing)
        is_sandbox_task = get_metadata_field(task_dict, "type") == "sandbox"
        prepare_only = bool(get_metadata_field(task_dict, "prepare_only", False))

        # Initialize execution status
        execution_status = {
            "status": "success",
            "progress": DEFAULT_PROGRESS_RUNNING,
            "error_msg": "",
            "callback_status": TaskStatus.RUNNING.value,
            "executor_name": executor_name,
            "executor_namespace": get_metadata_field(task_dict, "executor_namespace")
            or "",
        }

        try:
            # Determine execution path based on whether container name exists
            if executor_name:
                attach_executor_info(
                    task_dict,
                    execution_status["executor_name"],
                    execution_status.get("executor_namespace"),
                )
                if is_sandbox_task and prepare_only:
                    # Restore retries reserve a fresh runtime name under the task lease.
                    status = self.get_container_status(
                        executor_name, timeout=DOCKER_INSPECT_TIMEOUT_SECONDS
                    )
                    if status.get("status") != "not_found":
                        return {
                            "status": "failed",
                            "executor_name": executor_name,
                            "executor_namespace": execution_status[
                                "executor_namespace"
                            ],
                            "error_msg": (
                                "Could not confirm the reserved Docker container "
                                "name is available; retry sandbox activation"
                            ),
                            "retryable": True,
                        }
                    self._create_new_container(task_dict, task_info, execution_status)
                elif self._should_recreate_container(executor_name, task_id):
                    self._create_new_container(task_dict, task_info, execution_status)
                elif prepare_only:
                    self.wait_instance_ready(executor_name)
                else:
                    self._execute_in_existing_container(task_dict, execution_status)
            else:
                recovery_name = sandbox_recovery_name if is_sandbox_task else None
                execution_status["executor_name"] = (
                    recovery_name
                    or generate_executor_name(task_id, subtask_id, user_name)
                )
                attach_executor_info(
                    task_dict,
                    execution_status["executor_name"],
                    execution_status.get("executor_namespace"),
                )

                try:
                    self._create_new_container(task_dict, task_info, execution_status)
                except DockerContainerNameConflict:
                    if not is_sandbox_task:
                        raise
                    try:
                        recovered = self._recover_started_sandbox(
                            int(task_id), execution_status["executor_name"]
                        )
                    except (
                        OSError,
                        RedisError,
                        subprocess.SubprocessError,
                    ):
                        return {
                            "status": "failed",
                            "executor_name": execution_status["executor_name"],
                            "retryable": True,
                            "error_msg": "Could not verify Docker Sandbox for recovery",
                        }
                    if recovered is None:
                        raise
                    recovered_id, running = recovered
                    if not running:
                        return {
                            "status": "failed",
                            "executor_name": execution_status["executor_name"],
                            "retryable": True,
                            "recovered_container_id": recovered_id,
                            "error_msg": (
                                "Docker Sandbox is stopped and must be preserved "
                                "for workspace recovery"
                            ),
                        }
                    execution_status["recovered_container_id"] = recovered_id
        except ObsoleteExecutorDispatch:
            raise
        except Exception as e:
            # Unified exception handling
            self._handle_execution_exception(e, task_id, execution_status)

        # Call callback function only for regular tasks (not validation or sandbox tasks)
        # Validation/Sandbox tasks don't exist in the database, so we skip the callback
        # to avoid 404 errors when trying to update non-existent task status
        # Sandbox tasks use their own callback mechanism via task_type="sandbox"
        if not is_validation_task and not is_sandbox_task:
            # If there's an error, include it in both error_message and result.value
            # so the frontend can display it properly
            error_msg = execution_status.get("error_msg", "")
            result_value = {"value": error_msg} if error_msg else None

            self._call_callback(
                callback,
                task_id,
                subtask_id,
                execution_status["executor_name"],
                execution_status["progress"],
                execution_status["callback_status"],
                error_message=error_msg,
                result=result_value,
            )

        # Return unified result structure
        return self._create_result_response(execution_status)

    def _extract_task_info(self, task: Dict[str, Any]) -> Dict[str, Any]:
        """Extract basic task information from OpenAI or legacy format."""
        task_id = get_metadata_field(task, "task_id", DEFAULT_TASK_ID)
        subtask_id = get_metadata_field(task, "subtask_id", DEFAULT_TASK_ID)
        user_config = get_metadata_field(task, "user", {})
        user_name = user_config.get("name", "unknown")
        executor_name = get_metadata_field(task, "executor_name")

        return {
            "task_id": task_id,
            "subtask_id": subtask_id,
            "user_name": user_name,
            "executor_name": executor_name,
        }

    def _should_recreate_container(self, executor_name: str, task_id: int) -> bool:
        """Check if container should be recreated due to stale or non-running state.

        Quick liveness check: if the named container no longer exists or has
        already exited (e.g. after a subscription task completes), clean it up
        and restart with the same name rather than blocking wait_instance_ready
        for up to 180 s on a dead container.

        Args:
            executor_name: Name of the container to check
            task_id: Task ID for logging purposes

        Returns:
            True if container should be recreated, False if it can be reused
        """
        container_status = self.get_container_status(executor_name)

        # Container is running and healthy, can be reused
        if (
            container_status.get("exists", False)
            and container_status.get("status") == "running"
        ):
            return False

        # Container is stale or not running, needs recreation
        logger.info(
            f"Container '{executor_name}' is not running "
            f"(exists={container_status.get('exists')}, "
            f"status={container_status.get('status')}). "
            f"Removing stale container and restarting for task {task_id}."
        )

        # Remove the exited container so Docker won't complain about
        # name collision when we recreate it with the same executor_name.
        if container_status.get("exists", False):
            try:
                delete_container(executor_name)
                logger.info(f"Deleted stale container '{executor_name}'")
            except Exception as del_err:
                logger.warning(
                    f"Failed to delete stale container '{executor_name}': {del_err}"
                )

        return True

    def _execute_in_existing_container(
        self, task: Dict[str, Any], status: Dict[str, Any]
    ) -> None:
        """Execute task in existing container"""
        executor_name = status["executor_name"]
        ready_info = self.wait_instance_ready(executor_name)
        self._record_timing(task, instanceReadyAt=_current_epoch_ms())
        dispatch_result = self.dispatch_task_to_instance(
            task, executor_name, ready_info
        )

        # Existing container path keeps the historical callback progress behavior.
        status["progress"] = DEFAULT_PROGRESS_COMPLETE
        status["error_msg"] = dispatch_result.get("error_msg", "")

        # Task sent successfully to existing container, register for heartbeat monitoring
        # This handles re-execution cases where Redis keys were cleaned up after first completion
        task_id = get_metadata_field(task, "task_id")
        subtask_id = get_metadata_field(task, "subtask_id")
        task_type = get_metadata_field(task, "type", "online")

        self.register_task_for_heartbeat(
            task_id=task_id,
            subtask_id=subtask_id,
            executor_name=executor_name,
            task_type=task_type,
            context=f"existing container: {executor_name}",
        )

    def _should_keep_failed_validation_container(self, task: Dict[str, Any]) -> bool:
        """Whether to keep failed validation containers for debugging."""
        is_validation_task = get_metadata_field(task, "type") == "validation"
        if not is_validation_task:
            return False

        keep_flag = os.getenv("VALIDATION_KEEP_FAILED_CONTAINER", "false").lower()
        return keep_flag in ("1", "true", "yes", "on")

    def _get_container_port(
        self, executor_name: str
    ) -> tuple[Optional[int], Optional[str]]:
        """Get container port information.

        Args:
            executor_name: Container name

        Returns:
            Tuple of (host_port, error_message):
            - (port, None) if port found successfully
            - (None, error_message) if failed
        """
        port_result = get_container_ports(executor_name)
        logger.info(f"Container port info: {executor_name}, {port_result}")

        # Check if the request failed (container not found or not owned)
        if port_result.get("status") == "failed":
            error_msg = port_result.get(
                "error_msg", f"Failed to get ports for container {executor_name}"
            )
            logger.warning(f"Container port lookup failed: {error_msg}")
            return None, error_msg

        ports = port_result.get("ports", [])
        if not ports:
            error_msg = f"Container {executor_name} exists but has no ports mapped"
            logger.warning(error_msg)
            return None, error_msg

        return ports[0].get("host_port"), None

    def _send_task_to_container(
        self,
        task: Dict[str, Any],
        host: str,
        port: int,
        timeout: Optional[float] = None,
    ) -> requests.Response:
        """Send task to container API endpoint with trace context and request_id propagation"""
        endpoint = f"http://{host}:{port}{DEFAULT_API_ENDPOINT}"
        attachments = get_metadata_field(task, "attachments", []) or []
        logger.info(
            "Sending task to %s with attachment diagnostics: task_id=%s, "
            "subtask_id=%s, attachments=%d, attachment_ids=%s, "
            "has_auth_token=%s, backend_url_present=%s",
            endpoint,
            get_metadata_field(task, "task_id"),
            get_metadata_field(task, "subtask_id"),
            len(attachments) if isinstance(attachments, list) else 0,
            (
                [
                    attachment.get("id")
                    for attachment in attachments
                    if isinstance(attachment, dict)
                ]
                if isinstance(attachments, list)
                else []
            ),
            bool(get_metadata_field(task, "auth_token")),
            bool(get_metadata_field(task, "backend_url")),
        )

        request_kwargs = {}
        if timeout is not None:
            request_kwargs["timeout"] = timeout

        self._replace_timing(task, taskDispatchedAt=_current_epoch_ms())
        return self.requests.post(endpoint, json=task, **request_kwargs)

    def _create_new_container(
        self, task: Dict[str, Any], task_info: Dict[str, Any], status: Dict[str, Any]
    ) -> None:
        """Create new Docker container"""
        is_sandbox_task = get_metadata_field(task, "type") == "sandbox"
        prepare_only = bool(get_metadata_field(task, "prepare_only", False))
        executor_name = status["executor_name"]
        if not (is_sandbox_task or prepare_only) and (
            get_metadata_field(task, BINDING_TOKEN) is not None
        ):
            namespace = get_metadata_field(task, "executor_namespace") or ""
            task = bind_executor_for_dispatch(task, executor_name, namespace)
        callback_token = generate_callback_token()
        startup_task = task.copy()
        metadata = task.get("metadata")
        if isinstance(metadata, dict) and "task_id" in metadata:
            startup_task["metadata"] = {**metadata, CALLBACK_TOKEN: callback_token}
        else:
            startup_task[CALLBACK_TOKEN] = callback_token
        container_id = self.create_instance(startup_task, task_info, executor_name)
        self._record_timing(task, instanceCreateFinishedAt=_current_epoch_ms())

        if not is_sandbox_task:
            try:
                ready_info = self.wait_instance_ready(executor_name)
                self._record_timing(task, instanceReadyAt=_current_epoch_ms())
                if not prepare_only:
                    self.dispatch_task_to_instance(task, executor_name, ready_info)
            except Exception:
                # Avoid leaking an idle container when initial dispatch fails.
                if self._should_keep_failed_validation_container(task):
                    logger.info(
                        "Keeping failed validation container %s for debugging "
                        "(VALIDATION_KEEP_FAILED_CONTAINER=true)",
                        executor_name,
                    )
                else:
                    self._cleanup_failed_start(
                        container_id,
                        int(task_info["task_id"]),
                        executor_name,
                        callback_token,
                    )
                raise

    def _recover_started_sandbox(
        self, task_id: int, executor_name: str
    ) -> Optional[tuple[str, bool]]:
        """Resolve the interrupted Docker startup and its running state."""
        from executor_manager.services.sandbox.repository import get_sandbox_repository

        binding = get_sandbox_repository().load_executor_binding_full(
            task_id, sandbox=True, include_expired_owner=True
        )
        if not binding or binding.get("executor_name") != executor_name:
            return None
        container_id = binding.get("container_id")
        if not container_id:
            return None
        running = self.inspect_owned_sandbox_running(
            task_id, executor_name, container_id
        )
        return (container_id, running) if running is not None else None

    def verify_started_sandbox(
        self, task_id: int, executor_name: str, container_id: str
    ) -> bool:
        return (
            self.inspect_owned_sandbox_running(task_id, executor_name, container_id)
            is True
        )

    def inspect_owned_sandbox_running(
        self, task_id: int, executor_name: str, container_id: str
    ) -> Optional[bool]:
        """Return the running state of the verified container, or None if unmatched."""
        if not re.fullmatch(r"[0-9a-f]{64}", container_id):
            return None
        template = (
            '{{.Id}} {{.Name}} {{.State.Running}} {{index .Config.Labels "owner"}} '
            '{{index .Config.Labels "task_id"}} '
            '{{range .Config.Env}}{{if eq . "EXECUTOR_CALLBACK_SCOPE=sandbox"}}'
            "sandbox{{end}}{{end}}"
        )
        command = ["docker", "container", "inspect", "--format", template, container_id]
        result = self.subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=DOCKER_INSPECT_TIMEOUT_SECONDS,
        )
        if result.returncode:
            if inspect_reports_missing_container(result.stderr):
                return None
            raise subprocess.CalledProcessError(result.returncode, command)

        fields = result.stdout.split()
        if len(fields) < 5 or fields[2] not in {"true", "false"}:
            raise subprocess.SubprocessError("Invalid Docker Sandbox inspection output")
        container, name, running, *ownership = fields
        if [container, name, *ownership] != [
            container_id,
            f"/{executor_name}",
            CONTAINER_OWNER,
            str(task_id),
            "sandbox",
        ]:
            return None
        return running == "true"

    def _cleanup_failed_start(
        self,
        container_id: str,
        task_id: int,
        executor_name: str,
        callback_token: Optional[str],
        *,
        sandbox: bool = False,
    ) -> None:
        from executor_manager.services.sandbox.repository import get_sandbox_repository

        if delete_container(container_id).get("status") not in {"success", "not_found"}:
            logger.warning(
                "Could not remove executor %s after startup failure", executor_name
            )
            return
        if callback_token:
            get_sandbox_repository().delete_executor_binding(
                task_id,
                expected_executor_name=executor_name,
                expected_callback_token=callback_token,
                expected_container_id=container_id,
                sandbox=sandbox,
            )

    def create_instance(
        self, task: Dict[str, Any], task_info: Dict[str, Any], executor_name: str
    ) -> str:
        """Create a new Docker container instance."""
        task_id = task_info["task_id"]
        is_validation_task = get_metadata_field(task, "type") == "validation"

        # Check for custom base_image from bot configuration
        base_image = self._get_base_image_from_task(task)

        # Get executor image
        executor_image = self._get_executor_image(task)

        # If using custom base_image, ensure executor binary is up-to-date
        if base_image:
            self._ensure_executor_binary_updated(executor_image)

        # Prepare Docker command with optional base_image support
        cmd = self._prepare_docker_command(
            task, task_info, executor_name, executor_image, base_image
        )

        # Execute Docker command
        logger.info(
            f"Starting Docker container for task {task_id}: {executor_name} (base_image={base_image or 'default'})"
        )

        try:
            result = self.subprocess.run(
                cmd, check=True, capture_output=True, text=True
            )

            # Record container ID
            container_id = result.stdout.strip()
            callback_token = get_metadata_field(task, CALLBACK_TOKEN)
            if callback_token:
                self._publish_callback_binding(task, executor_name, container_id)
            logger.info(
                f"Started Docker container {executor_name} with ID {container_id}"
            )

            # Register regular tasks to RunningTaskTracker for heartbeat monitoring
            # This enables OOM detection for non-sandbox tasks
            self.register_task_for_heartbeat(
                task_id=task_id,
                subtask_id=task_info["subtask_id"],
                executor_name=executor_name,
                task_type=get_metadata_field(task, "type", "online"),
            )

            # For validation tasks, report starting_container stage
            if is_validation_task:
                self._report_validation_stage(
                    task,
                    stage="starting_container",
                    status="running",
                    progress=50,
                    message="Container started, running validation checks",
                )

            # Check if container is still running after a short delay
            # This catches cases where the container exits immediately (e.g., binary incompatibility)
            if base_image:
                try:
                    self._check_container_health(
                        task, executor_name, container_id, is_validation_task
                    )
                except RuntimeError:
                    if not self._should_keep_failed_validation_container(task):
                        self._cleanup_failed_start(
                            container_id,
                            int(task_id),
                            executor_name,
                            callback_token,
                            sandbox=get_metadata_field(task, "type") == "sandbox",
                        )
                    raise
            return container_id

        except subprocess.CalledProcessError as e:
            # Use the selected image and exit code only. Docker's diagnostics
            # and command arguments can contain runtime credentials.
            image = base_image or executor_image
            error_msg = f"Docker run error: exited with status {e.returncode}"
            if re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}"
                r"(?:@[A-Za-z0-9_+.-]+:[0-9a-fA-F]{32,128})?",
                image,
            ):
                error_msg += f" (image {image})"
            # For validation tasks, report image pull or container start failure
            if is_validation_task:
                # Ignore long layer progress histories preceding the final error.
                detail = (e.stderr or "")[-8192:].lower()
                failure = validation_pull_failure(detail)
                stage = (
                    "pulling_image"
                    if failure or "pull" in detail or "not found" in detail
                    else "starting_container"
                )
                message, reason = failure or (
                    f"Container start failed: {error_msg}",
                    error_msg,
                )
                self._report_validation_stage(
                    task,
                    stage=stage,
                    status="failed",
                    progress=100,
                    message=message,
                    error_message=reason,
                    valid=False,
                )
            if "is already in use by container" in (e.stderr or "").lower():
                raise DockerContainerNameConflict(error_msg) from None
            raise RuntimeError(error_msg) from None

    def _publish_callback_binding(
        self, task: Dict[str, Any], executor_name: str, container_id: str
    ) -> None:
        """Publish the credential only after Docker has created this instance."""
        from executor_manager.services.sandbox.repository import get_sandbox_repository

        task_type = get_metadata_field(task, "type")
        task_id = int(get_metadata_field(task, "task_id"))
        callback_token = get_metadata_field(task, CALLBACK_TOKEN)
        sandbox = task_type == "sandbox"
        repository = get_sandbox_repository()
        guard = (
            {"require_pending_sandbox": True}
            if sandbox and get_metadata_field(task, "prepare_only", False)
            else {}
        )
        if repository.save_executor_binding(
            task_id,
            executor_name,
            sandbox=sandbox,
            callback_token=callback_token,
            container_id=container_id,
            **guard,
        ):
            return

        # Redis may have applied the write before the connection failed.
        binding = repository.load_executor_binding_full(task_id, sandbox=sandbox)
        if (
            binding
            and binding.get("executor_name") == executor_name
            and binding.get("container_id") == container_id
            and binding.get("callback_token") == callback_token
        ):
            return

        self._cleanup_failed_start(
            container_id, task_id, executor_name, callback_token, sandbox=sandbox
        )
        message = "Could not persist executor callback credential"
        if task_type == "validation":
            self._report_validation_stage(
                task,
                stage="starting_container",
                status="failed",
                progress=100,
                message=message,
                valid=False,
            )
        raise RuntimeError(message)

    @staticmethod
    def _record_timing(task: Dict[str, Any], **boundaries: int) -> None:
        """Record executor wall-time boundaries in the task payload."""
        if not boundaries:
            return
        timing = task.setdefault("metadata", {}).get("timing")
        if not isinstance(timing, dict):
            timing = {}
            task["metadata"]["timing"] = timing
        for key, value in boundaries.items():
            timing.setdefault(key, value)
        _record_stage_durations(timing, boundaries)

    @staticmethod
    def _replace_timing(task: Dict[str, Any], **boundaries: int) -> None:
        """Replace boundary values and derive durations from the same attempt."""
        if not boundaries:
            return
        timing = task.setdefault("metadata", {}).get("timing")
        if not isinstance(timing, dict):
            timing = {}
            task["metadata"]["timing"] = timing
        for key, value in boundaries.items():
            timing[key] = value
        _record_stage_durations(timing, boundaries)

    @staticmethod
    def _reset_attempt_timing(task: Dict[str, Any], **boundaries: int) -> None:
        """Replace attempt-local boundaries when a new container is created."""
        timing = task.setdefault("metadata", {}).get("timing")
        if not isinstance(timing, dict):
            timing = {}
            task["metadata"]["timing"] = timing
        for key in (
            "instanceCreateStartedAt",
            "instanceCreateFinishedAt",
            "instanceReadyAt",
            "taskDispatchedAt",
            "createDurationMs",
            "waitReadyDurationMs",
            "provisionDurationMs",
            "dispatchDurationMs",
        ):
            timing.pop(key, None)
        DockerExecutor._replace_timing(task, **boundaries)

    def wait_instance_ready(self, executor_name: str) -> Dict[str, Any]:
        """Wait for a Docker container instance to become ready."""
        port = self._wait_for_container_ready(executor_name)
        return {"port": port}

    def dispatch_task_to_instance(
        self,
        task: Dict[str, Any],
        executor_name: str,
        ready_info: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Dispatch task to a ready Docker container instance."""
        port = ready_info.get("port")
        if port is None:
            raise RuntimeError(
                f"Ready info for {executor_name} does not contain mapped port"
            )
        namespace = get_metadata_field(task, "executor_namespace") or ""
        task = bind_executor_for_dispatch(task, executor_name, namespace)
        return self._dispatch_initial_task_to_new_container(task, executor_name, port)

    def _wait_for_container_ready(self, executor_name: str) -> int:
        """Wait for container readiness and return mapped host port.

        Readiness criteria:
        1. Container exists and status is running
        2. Container has at least one mapped port
        3. HTTP probe endpoint responds successfully

        Returns:
            Ready container host port

        Raises:
            RuntimeError: If container is not ready within timeout window
        """
        max_retries = max(
            int(
                os.getenv(
                    "EXECUTOR_READY_MAX_RETRIES",
                    os.getenv("SANDBOX_READY_MAX_RETRIES", "180"),
                )
            ),
            1,
        )
        retry_interval = max(
            float(
                os.getenv(
                    "EXECUTOR_READY_INTERVAL",
                    os.getenv("SANDBOX_READY_INTERVAL", "1"),
                )
            ),
            0,
        )
        success_threshold = max(
            int(os.getenv("EXECUTOR_READY_SUCCESS_THRESHOLD", "1")),
            1,
        )

        success_count = 0
        last_error = "container not ready"

        for attempt in range(1, max_retries + 1):
            status = self.get_container_status(executor_name)
            if not status.get("exists", False):
                success_count = 0
                last_error = status.get("error_msg") or "container does not exist"
            elif status.get("status") != "running":
                success_count = 0
                last_error = f"container status is '{status.get('status', 'unknown')}'"
            else:
                port, port_error = self._get_container_port(executor_name)
                if port is None:
                    success_count = 0
                    last_error = port_error or "container port not available"
                elif self._is_container_http_ready(port):
                    success_count += 1
                    if success_count >= success_threshold:
                        logger.info(
                            f"Container ready: {executor_name}, port={port}, "
                            f"attempt={attempt}/{max_retries}"
                        )
                        return port
                else:
                    success_count = 0
                    last_error = "http health probe failed"

            logger.debug(
                f"Waiting container ready {attempt}/{max_retries} for {executor_name}: "
                f"{last_error}"
            )
            if attempt < max_retries and retry_interval > 0:
                time.sleep(retry_interval)

        raise RuntimeError(
            f"Container {executor_name} failed to become ready: {last_error}"
        )

    def _is_container_http_ready(self, port: int) -> bool:
        """Check container HTTP readiness via /ready then fallback /."""
        timeout = float(os.getenv("EXECUTOR_READY_HTTP_TIMEOUT", "2"))
        endpoints = ["/ready", "/"]
        for path in endpoints:
            url = f"http://{DEFAULT_DOCKER_HOST}:{port}{path}"
            try:
                response = self.requests.get(url, timeout=timeout)
                if response.status_code < 500:
                    return True
            except requests.RequestException:
                continue
        return False

    def _dispatch_initial_task_to_new_container(
        self, task: Dict[str, Any], executor_name: str, port: int
    ) -> Dict[str, Any]:
        """Dispatch first task request to a ready container.

        Args:
            task: Task payload in OpenAI Responses API format
            executor_name: Container name
            port: Ready container host port

        Raises:
            RuntimeError: If request dispatch fails after retries
        """
        is_validation_task = get_metadata_field(task, "type") == "validation"
        if is_validation_task:
            # Validation tasks may spend longer in start callback path.
            # Use dedicated limits to avoid false timeout and duplicate dispatches.
            max_retries = max(
                int(os.getenv("VALIDATION_INITIAL_DISPATCH_MAX_RETRIES", "1")),
                1,
            )
            retry_interval = max(
                float(os.getenv("VALIDATION_INITIAL_DISPATCH_RETRY_INTERVAL", "1")),
                0,
            )
            request_timeout = max(
                float(os.getenv("VALIDATION_INITIAL_DISPATCH_TIMEOUT", "60")),
                0.1,
            )
        else:
            max_retries = max(
                int(os.getenv("EXECUTOR_INITIAL_DISPATCH_MAX_RETRIES", "3")),
                1,
            )
            retry_interval = max(
                float(os.getenv("EXECUTOR_INITIAL_DISPATCH_RETRY_INTERVAL", "1")),
                0,
            )
            request_timeout = max(
                float(os.getenv("EXECUTOR_INITIAL_DISPATCH_TIMEOUT", "10")),
                0.1,
            )
        last_error = "unknown error"

        for attempt in range(1, max_retries + 1):
            try:
                response = self._send_task_to_container(
                    task,
                    DEFAULT_DOCKER_HOST,
                    port,
                    timeout=request_timeout,
                )
                if response.status_code == 200:
                    error_msg = ""
                    try:
                        error_msg = response.json().get("error_msg", "")
                    except Exception:
                        error_msg = ""
                    logger.info(
                        f"Initial task dispatched successfully to {executor_name} "
                        f"(attempt {attempt}/{max_retries})"
                    )
                    return {"status": "success", "error_msg": error_msg}

                response_text = getattr(response, "text", "") or ""
                last_error = (
                    f"status={response.status_code}, response={response_text[:500]}"
                )
            except requests.RequestException as e:
                last_error = str(e)

            logger.warning(
                f"Initial task dispatch attempt {attempt}/{max_retries} failed for "
                f"{executor_name}: {last_error}"
            )
            if attempt < max_retries and retry_interval > 0:
                time.sleep(retry_interval)

        raise RuntimeError(
            f"Failed to dispatch initial task to container {executor_name}: {last_error}"
        )

    def _check_container_health(
        self,
        task: Dict[str, Any],
        executor_name: str,
        container_id: str,
        is_validation_task: bool,
    ) -> None:
        """
        Check if container is still running after startup.

        This catches cases where the container exits immediately due to:
        - Binary incompatibility (glibc vs musl)
        - Missing dependencies
        - Entrypoint errors

        Args:
            task: Task data
            executor_name: Display name for diagnostics
            container_id: Immutable ID of the container just started
            is_validation_task: Whether this is a validation task
        """
        # Wait a short time for container to potentially fail
        time.sleep(2)

        try:
            # Check container status
            inspect_result = self.subprocess.run(
                ["docker", "inspect", "--format", "{{.State.Status}}", container_id],
                capture_output=True,
                text=True,
                timeout=10,
            )

            if inspect_result.returncode != 0:
                logger.warning(f"Failed to inspect container {executor_name}")
                return

            container_status = inspect_result.stdout.strip()

            if container_status == "exited":
                # Container has exited, get logs to understand why
                logs_result = self.subprocess.run(
                    ["docker", "logs", "--tail", "50", container_id],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )

                # Get exit code
                exit_code_result = self.subprocess.run(
                    [
                        "docker",
                        "inspect",
                        "--format",
                        "{{.State.ExitCode}}",
                        container_id,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                exit_code = (
                    exit_code_result.stdout.strip()
                    if exit_code_result.returncode == 0
                    else "unknown"
                )

                # Combine stdout and stderr for logs
                container_logs = (
                    logs_result.stdout or logs_result.stderr or "No logs available"
                )

                # Detect common error patterns
                error_msg = self._analyze_container_failure(container_logs, exit_code)

                logger.error(
                    f"Container {executor_name} exited immediately with code {exit_code}: {error_msg}"
                )

                # Report failure for validation tasks
                if is_validation_task:
                    self._report_validation_stage(
                        task,
                        stage="starting_container",
                        status="failed",
                        progress=100,
                        message=f"Container exited immediately: {error_msg}",
                        error_message=error_msg,
                        valid=False,
                    )

                    # Raise exception to mark task as failed
                    raise RuntimeError(f"Container exited immediately: {error_msg}")
                if get_metadata_field(task, "type") == "sandbox":
                    raise RuntimeError(
                        f"Container exited immediately with code {exit_code}"
                    )

        except subprocess.TimeoutExpired:
            logger.warning(f"Timeout checking container health for {executor_name}")
        except RuntimeError:
            # Re-raise RuntimeError from container failure
            raise
        except Exception as e:
            logger.warning(f"Error checking container health: {e}")

    def _analyze_container_failure(self, logs: str, exit_code: str) -> str:
        """
        Analyze container logs to determine the cause of failure.

        Args:
            logs: Container logs
            exit_code: Container exit code

        Returns:
            Human-readable error message
        """
        logs_lower = logs.lower()

        # Check for common error patterns
        if "no such file or directory" in logs_lower and "exec" in logs_lower:
            return "Binary incompatibility: The executor binary cannot run in this image. This usually happens when the base image uses a different C library (e.g., Alpine uses musl while the executor was built with glibc). Please use a glibc-based image like Ubuntu, Debian, or AlmaLinux."

        if "not found" in logs_lower and (
            "libc" in logs_lower or "ld-linux" in logs_lower
        ):
            return "Missing C library: The base image is missing required system libraries. Please use a glibc-based image."

        if "permission denied" in logs_lower:
            return "Permission denied: The executor binary does not have execute permissions or the user lacks required permissions."

        if exit_code == "127":
            return "Command not found: The entrypoint or command could not be found in the container."

        if exit_code == "126":
            return "Permission denied or not executable: The entrypoint exists but cannot be executed."

        # Container output may contain credentials. Only report known diagnostics.
        return f"Container exited with code {exit_code}. Check the container logs for details."

    def _ensure_executor_binary_updated(self, executor_image: str) -> None:
        """
        Ensure executor binary in Named Volume is up-to-date before starting container.

        This method checks if the executor binary in the Named Volume matches the
        current executor image digest. If not, it extracts the latest binary.

        Args:
            executor_image: The executor image to extract binary from
        """
        from executor_manager.executors.docker.binary_extractor import (
            extract_executor_binary,
        )

        try:
            logger.info(f"Checking executor binary for image: {executor_image}")
            if extract_executor_binary():
                logger.info("Executor binary is up-to-date")
            else:
                logger.warning(
                    "Failed to update executor binary, using existing version"
                )
        except Exception as e:
            logger.warning(
                f"Error checking executor binary: {e}, using existing version"
            )

    def _get_base_image_from_task(self, task: Dict[str, Any]) -> Optional[str]:
        """Extract custom base_image from task's bot configuration"""
        bots = get_metadata_field(task, "bot", [])
        if bots and isinstance(bots, list) and len(bots) > 0:
            # Use the first bot's base_image if available
            first_bot = bots[0]
            if isinstance(first_bot, dict):
                return first_bot.get("base_image")
        return None

    def _get_executor_image(self, task: Dict[str, Any]) -> str:
        """Get executor image name"""
        executor_image = get_metadata_field(
            task, "executor_image", os.getenv("EXECUTOR_IMAGE", "")
        )
        if not executor_image:
            raise ValueError("Executor image not provided")
        return executor_image

    def _prepare_docker_command(
        self,
        task: Dict[str, Any],
        task_info: Dict[str, Any],
        executor_name: str,
        executor_image: str,
        base_image: Optional[str] = None,
    ) -> List[str]:
        """
        Prepare Docker run command.

        If base_image is provided, uses the Init Container pattern:
        - Uses the custom base_image as container image
        - Mounts executor binary from Named Volume
        - Overrides entrypoint to /app/executor

        Args:
            task: Task information
            task_info: Extracted task info
            executor_name: Container name
            executor_image: Default executor image
            base_image: Optional custom base image
        """
        from executor_manager.executors.docker.binary_extractor import (
            EXECUTOR_BINARY_VOLUME,
        )

        task_id = task_info["task_id"]
        subtask_id = task_info["subtask_id"]
        user_name = task_info["user_name"]

        # Basic command
        cmd = [
            "docker",
            "run",
            "-d",  # Run in background mode
            "--init",  # Enable init process (tini) for proper signal handling and process cleanup
            "--name",
            executor_name,
            # Add labels for container management
            "--label",
            f"owner={CONTAINER_OWNER}",
            "--label",
            f"task_id={task_id}",
            "--label",
            f"subtask_id={subtask_id}",
            "--label",
            f"user={user_name}",
            "--label",
            f"aigc.weibo.com/team-mode={get_metadata_field(task, 'mode', 'default')}",
            "--label",
            f"aigc.weibo.com/task-type={get_metadata_field(task, 'type', 'online')}",
            "--label",
            f"subtask_next_id={get_metadata_field(task, 'subtask_next_id', '')}",
        ]

        # Conditionally disable seccomp for older kernels (e.g., CentOS 7)
        # This fixes EPERM errors with Bun/Node.js runtimes on kernels < 4.0
        if not self._should_enable_seccomp():
            cmd.extend(["--security-opt", "seccomp=unconfined"])
            logger.info("Disabled seccomp for compatibility with older kernel")

        # Environment variables
        # Do NOT set TASK_INFO to avoid startup auto-execution.
        # executor_manager dispatches task requests explicitly after container startup.
        is_sandbox = get_metadata_field(task, "type") == "sandbox"
        if is_sandbox:
            # For sandbox mode, pass auth_token and task_id via environment variables
            # so the container can call Backend API to fetch and download skills
            auth_token = get_metadata_field(task, "auth_token")
            if auth_token:
                cmd.extend(["-e", f"AUTH_TOKEN={auth_token}"])
            sandbox_task_id = get_metadata_field(task, "task_id")
            if sandbox_task_id:
                cmd.extend(["-e", f"TASK_ID={sandbox_task_id}"])

        cmd.extend(
            [
                "-e",
                f"EXECUTOR_NAME={executor_name}",
                "-e",
                "EXECUTOR_MODE=docker",
                "-e",
                f"TZ={DEFAULT_TIMEZONE}",
                "-e",
                f"LANG={DEFAULT_LOCALE}",
                "-e",
                f"EXECUTOR_ENV={EXECUTOR_ENV}",
                # Mount
                "-v",
                f"{DOCKER_SOCKET_PATH}:{DOCKER_SOCKET_PATH}",
            ]
        )

        debug_stdout = os.environ.get("WEGENT_DEBUG_CLAUDE_STDOUT")
        if debug_stdout is not None:
            cmd.extend(["-e", f"WEGENT_DEBUG_CLAUDE_STDOUT={debug_stdout}"])

        identity_env = build_task_identity_env(
            skill_identity_token=get_metadata_field(task, "skill_identity_token"),
            user_name=user_name,
        )
        for key, value in identity_env.items():
            cmd.extend(["-e", f"{key}={value}"])

        # If using custom base_image, mount executor binary from Named Volume
        if base_image:
            cmd.extend(
                [
                    "-v",
                    f"{EXECUTOR_BINARY_VOLUME}:/app:ro",  # Mount executor binary as read-only
                    "--entrypoint",
                    "/app/executor",  # Override entrypoint
                ]
            )
            logger.info(
                f"Using custom base image mode: {base_image} with executor from {EXECUTOR_BINARY_VOLUME}"
            )

        # Add TASK_API_DOMAIN environment variable for executor to access backend API
        self._add_task_api_domain(cmd)

        # Add the keys the executor needs to read the git token it is handed
        self._add_git_token_crypto(cmd)

        # Add workspace mount
        self._add_workspace_mount(cmd)

        # Add network configuration
        self._add_network_config(cmd)

        # Docker allocates the host port when it starts the container.
        cmd.extend(
            [
                "-p",
                f"{PORT_RANGE_MIN}-{PORT_RANGE_MAX}:{DEFAULT_RUNTIME_PORT}",
                "-e",
                f"PORT={DEFAULT_RUNTIME_PORT}",
            ]
        )

        # Add callback URL
        self._add_callback_url(cmd, task)

        # Add heartbeat environment variables for OOM detection
        self._add_heartbeat_env_vars(cmd, task)

        # Add OpenTelemetry trace context for distributed tracing
        self._add_trace_context(cmd)

        # Add executor image (use base_image if provided, otherwise use default executor_image)
        final_image = base_image if base_image else executor_image
        cmd.append(final_image)

        return cmd

    def _add_task_api_domain(self, cmd: List[str]) -> None:
        """Add TASK_API_DOMAIN environment variable for executor to access backend API"""
        task_api_domain = os.getenv("TASK_API_DOMAIN", "")
        if task_api_domain:
            cmd.extend(["-e", f"TASK_API_DOMAIN={task_api_domain}"])
            logger.debug(
                f"Added TASK_API_DOMAIN environment variable: {task_api_domain}"
            )

    def _add_workspace_mount(self, cmd: List[str]) -> None:
        """Add workspace mount configuration"""
        executor_workspace = os.getenv("EXECUTOR_WORKSPACE", "")
        if executor_workspace:
            os.makedirs(executor_workspace, exist_ok=True)
            cmd.extend(
                [
                    "-v",
                    f"{executor_workspace}:{WORKSPACE_MOUNT_PATH}",
                    "-e",
                    f"WORKSPACE_ROOT={WORKSPACE_MOUNT_PATH}",
                ]
            )

    def _add_git_token_crypto(self, cmd: List[str]) -> None:
        """Pass through the keys that decrypt the git token in the task payload.

        The backend sends the token as it is stored, which is encrypted, and the
        executor decrypts it before cloning. Without these the executor finds a
        credential it cannot read, drops it, and git falls back to prompting for a
        username -- surfacing as "could not read Username for ..." with nothing
        pointing at the missing key.

        Absent values are not forwarded: an empty key would make the executor decrypt
        with a default that produces a wrong token, which fails as an authentication
        error rather than as the configuration error it is.
        """
        for name in ("GIT_TOKEN_AES_KEY", "GIT_TOKEN_AES_IV"):
            value = os.getenv(name, "")
            if value:
                cmd.extend(["-e", f"{name}={value}"])
            else:
                logger.warning(
                    "%s is not set, so an encrypted git token cannot be read inside "
                    "the executor and cloning a private repository will fail",
                    name,
                )

    def _add_network_config(self, cmd: List[str]) -> None:
        """Add network configuration"""
        network = os.getenv("NETWORK", "")
        if network:
            cmd.extend(["--network", network])

    def _add_callback_url(self, cmd: List[str], task: Dict[str, Any]) -> None:
        """Add callback URL and task-scoped authentication configuration."""
        callback_url = build_callback_url(task)
        if callback_url:
            cmd.extend(["-e", f"CALLBACK_URL={callback_url}"])
        callback_token = get_metadata_field(task, CALLBACK_TOKEN)
        if callback_token:
            scope = (
                "sandbox" if get_metadata_field(task, "type") == "sandbox" else "task"
            )
            cmd.extend(
                [
                    "-e",
                    f"EXECUTOR_CALLBACK_TOKEN={callback_token}",
                    "-e",
                    f"EXECUTOR_CALLBACK_SCOPE={scope}",
                ]
            )

    def _add_heartbeat_env_vars(self, cmd: List[str], task: Dict[str, Any]) -> None:
        """Add environment variables for heartbeat service.

        This enables heartbeat monitoring for both sandbox and regular tasks
        to detect executor crashes (OOM, etc.).

        For sandbox tasks: uses sandbox_id as identifier, HEARTBEAT_TYPE=sandbox
        For regular tasks: uses task_id as identifier, HEARTBEAT_TYPE=task

        Environment variables added:
        - HEARTBEAT_ID: Identifier for heartbeat service (sandbox_id or task_id)
        - HEARTBEAT_TYPE: Type of heartbeat (sandbox or task)
        - HEARTBEAT_ENABLED: Enable heartbeat service
        - EXECUTOR_MANAGER_HEARTBEAT_BASE_URL: Heartbeat endpoint base URL

        Args:
            cmd: Docker command list to extend
            task: Task dictionary containing task info and sandbox_metadata
        """
        task_type = get_metadata_field(task, "type", "online")
        is_validation = task_type == "validation"

        # For validation tasks, only set EXECUTOR_MANAGER_HEARTBEAT_BASE_URL for callback
        # Skip other heartbeat settings as validation tasks are short-lived
        if is_validation:
            callback_url = build_callback_url(task)
            if callback_url and "/callback" in callback_url:
                base_url = callback_url.replace("/callback", "")
                cmd.extend(["-e", f"EXECUTOR_MANAGER_HEARTBEAT_BASE_URL={base_url}"])
            return

        is_sandbox = task_type == "sandbox"

        # Determine heartbeat ID and type
        if is_sandbox:
            sandbox_metadata = get_metadata_field(task, "sandbox_metadata", {})
            heartbeat_id = (
                sandbox_metadata.get("sandbox_id") if sandbox_metadata else None
            )
            heartbeat_type = "sandbox"
        else:
            # For regular tasks, use task_id
            heartbeat_id = str(get_metadata_field(task, "task_id", ""))
            heartbeat_type = "task"

        if not heartbeat_id:
            logger.debug("No heartbeat_id available, skipping heartbeat env vars")
            return

        # Add heartbeat environment variables
        cmd.extend(["-e", f"HEARTBEAT_ID={heartbeat_id}"])
        cmd.extend(["-e", f"HEARTBEAT_TYPE={heartbeat_type}"])
        cmd.extend(["-e", "HEARTBEAT_ENABLED=true"])

        # Build heartbeat base URL from callback URL
        callback_url = build_callback_url(task)
        if callback_url and "/callback" in callback_url:
            # Convert callback URL to base URL for heartbeat service
            # From: http://host:port/executor-manager/callback
            # To:   http://host:port/executor-manager
            base_url = callback_url.replace("/callback", "")
            cmd.extend(["-e", f"EXECUTOR_MANAGER_HEARTBEAT_BASE_URL={base_url}"])

        logger.info(
            f"Added heartbeat env vars for {heartbeat_type} task: "
            f"HEARTBEAT_ID={heartbeat_id}, HEARTBEAT_TYPE={heartbeat_type}"
        )

    def _add_trace_context(self, cmd: List[str]) -> None:
        """
        Add OpenTelemetry configuration and trace context environment variables.

        This propagates both the OTEL configuration and current trace context
        to the executor container, allowing it to:
        1. Initialize OpenTelemetry with the same configuration
        2. Continue the trace started by executor_manager
        """
        otel_config = get_otel_config()
        if not otel_config.enabled:
            return

        try:
            # Add OTEL configuration environment variables
            # These are needed for executor to initialize OpenTelemetry
            cmd.extend(
                [
                    "-e",
                    "OTEL_ENABLED=true",
                    "-e",
                    f"OTEL_SERVICE_NAME=wegent-executor",  # Use executor-specific service name
                    "-e",
                    f"OTEL_EXPORTER_OTLP_ENDPOINT={otel_config.otlp_endpoint}",
                    "-e",
                    f"OTEL_TRACES_SAMPLER_ARG={otel_config.sampler_ratio}",
                    "-e",
                    f"OTEL_METRICS_ENABLED={'true' if otel_config.metrics_enabled else 'false'}",
                    "-e",
                    f"OTEL_CAPTURE_REQUEST_HEADERS={'true' if otel_config.capture_request_headers else 'false'}",
                    "-e",
                    f"OTEL_CAPTURE_REQUEST_BODY={'true' if otel_config.capture_request_body else 'false'}",
                    "-e",
                    f"OTEL_CAPTURE_RESPONSE_HEADERS={'true' if otel_config.capture_response_headers else 'false'}",
                    "-e",
                    f"OTEL_CAPTURE_RESPONSE_BODY={'true' if otel_config.capture_response_body else 'false'}",
                    "-e",
                    f"OTEL_MAX_BODY_SIZE={otel_config.max_body_size}",
                ]
            )
            logger.debug("Added OTEL configuration env vars to container")

            # Add trace context for distributed tracing continuity
            from shared.telemetry.context import get_trace_context_env_vars

            trace_env_vars = get_trace_context_env_vars()
            for key, value in trace_env_vars.items():
                cmd.extend(["-e", f"{key}={value}"])
                logger.debug(f"Added trace context env var: {key}={value[:50]}...")
        except Exception as e:
            logger.warning(f"Failed to add trace context: {e}")

    def _handle_execution_exception(
        self, exception: Exception, task_id: int, status: Dict[str, Any]
    ) -> None:
        """Handle exceptions during execution uniformly"""
        if isinstance(exception, subprocess.CalledProcessError):
            # Docker can include runtime environment values in its diagnostics.
            error_msg = f"Docker run error: exited with status {exception.returncode}"
            logger.error("Task %s: %s", task_id, error_msg)
        else:
            logger.error(f"Error for task {task_id}: {str(exception)}")
            error_msg = f"Error: {str(exception)}"

        status["status"] = "failed"
        status["progress"] = DEFAULT_PROGRESS_COMPLETE
        status["error_msg"] = error_msg
        status["callback_status"] = TaskStatus.FAILED.value

    def _create_result_response(self, status: Dict[str, Any]) -> Dict[str, Any]:
        """Create unified return result structure"""
        result = {
            "status": status["status"],
            "executor_name": status["executor_name"],
            "executor_namespace": status.get("executor_namespace", ""),
        }

        if status["status"] != "success":
            result["error_msg"] = status["error_msg"]
        if "recovered_container_id" in status:
            result["recovered_container_id"] = status["recovered_container_id"]

        return result

    def get_executor_cleanup_target(
        self, executor_name: str
    ) -> Optional[tuple[int, str, bool]]:
        """Resolve a cleanup target to the ID and task of an owned Docker container."""
        container_id = find_owned_container_id(executor_name)
        if container_id is None:
            return None
        details = get_running_task_details(
            include_stopped=True, container_id=container_id
        )
        for container in details["containers"]:
            if container["container_id"] == container_id and container["task_id"]:
                return (
                    int(container["task_id"]),
                    container_id,
                    container["task_type"] == "sandbox",
                )
        raise RuntimeError("Could not confirm the Docker container task ID")

    def delete_executor(
        self,
        executor_name: str,
        *,
        expected_container_id: Optional[str] = None,
        can_delete: Callable[[], bool] | None = None,
    ) -> Dict[str, Any]:
        """
        Delete a Docker container.

        Args:
            executor_name (str): Name of the container to delete.

        Returns:
            Dict[str, Any]: Deletion result with unified structure.
        """
        try:
            if expected_container_id:
                if can_delete is not None and not can_delete():
                    return {
                        "status": "failed",
                        "error_msg": "Container deletion could not be fenced",
                    }
                # This ID was verified and recorded before the initial deletion.
                return {
                    **delete_container(expected_container_id),
                    "container_id": expected_container_id,
                }
            # Check if container exists and is owned by executor_manager
            container_id = find_owned_container_id(executor_name)
            if expected_container_id == "" and container_id is not None:
                return {
                    "status": "failed",
                    "error_msg": "Docker container changed; retry deletion",
                }
            if container_id is None:
                status = self.get_container_status(
                    executor_name, timeout=DOCKER_INSPECT_TIMEOUT_SECONDS
                ).get("status")
                if status == "not_found":
                    return {"status": "not_found"}
                if status in {"error", "unknown", None}:
                    return {
                        "status": "failed",
                        "error_msg": "Could not confirm the Docker container identity",
                    }
                return {
                    "status": "unauthorized",
                    "error_msg": f"Container '{executor_name}' is not owned by {CONTAINER_OWNER}",
                }

            # Delete container
            if can_delete is not None and not can_delete():
                return {
                    "status": "failed",
                    "error_msg": "Container deletion could not be fenced",
                }
            return {**delete_container(container_id), "container_id": container_id}
        except Exception as e:
            logger.error(f"Error deleting container {executor_name}: {e}")
            return {
                "status": "failed",
                "error_msg": f"Error deleting container: {str(e)}",
            }

    def cancel_task(
        self, task_id: int, subtask_id: Optional[int] = None
    ) -> Dict[str, Any]:
        """
        Cancel a running task by calling the executor's cancel API.

        Args:
            task_id (int): Task ID to cancel.
            subtask_id (Optional[int]): Exact Subtask ID to cancel when known.

        Returns:
            Dict[str, Any]: Cancellation result with unified structure.
        """
        try:
            # Find the container running this task
            result = get_running_task_details()

            logger.info(f"Running task details for cancellation: {result}")

            if result.get("status") != "success":
                logger.warning(
                    f"Failed to find container for task {task_id}: {result.get('error_msg', 'Unknown error')}"
                )
                return {
                    "status": "failed",
                    "error_msg": f"Failed to find running container for task {task_id}",
                }

            containers = result.get("containers", [])
            container_detail = next(
                (d for d in containers if str(d.get("task_id")) == str(task_id)), None
            )

            if not container_detail:
                logger.warning(f"Task {task_id} is not currently running")
                return {
                    "status": "failed",
                    "error_msg": f"Task {task_id} is not currently running",
                }
            task_ids = result.get("task_ids", [])

            container_name = container_detail.get("container_name")
            if not container_name:
                logger.error(f"Could not find executor name for task {task_id}")
                return {
                    "status": "failed",
                    "error_msg": f"Could not find executor name for task {task_id}",
                }

            # Get container port
            port, error_msg = self._get_container_port(container_name)
            if not port:
                logger.error(
                    f"Could not find port for container {container_name}: {error_msg}"
                )
                return {
                    "status": "failed",
                    "error_msg": error_msg
                    or f"Could not find port for container {container_name}",
                }

            cancel_url = (
                f"http://{DEFAULT_DOCKER_HOST}:{port}/api/tasks/cancel"
                f"?task_id={task_id}"
            )
            if subtask_id is not None:
                cancel_url += f"&subtask_id={subtask_id}"

            # Call the executor's cancel API
            logger.info(f"Calling cancel API for task {task_id} at {cancel_url}")

            try:
                response = self.requests.post(cancel_url, timeout=10)
                response.raise_for_status()

                logger.info(f"Successfully cancelled task {task_id}")
                return {
                    "status": "success",
                    "task_ids": task_ids,
                    "containers": containers,
                    "message": f"Task {task_id} cancellation requested successfully",
                }
            except requests.RequestException as e:
                logger.info(f"Failed to call cancel API for task {task_id}: {e}")

                # The executor stops the run and sends its final callback before
                # answering this request, and the backend may delete the container
                # while handling that callback. If the container is gone or in a
                # state that has no processes left, nothing is left to cancel, so
                # the cancellation did take effect. Only a conclusive lookup of a
                # stopped container counts: an inconclusive lookup, a frozen
                # (paused) container or one that is restarting must stay a failure.
                # Removal takes a moment after the kill, so keep looking for a
                # bounded time instead of deciding on one early lookup.
                remaining = CANCEL_STOP_WAIT_SECONDS
                deadline = time.monotonic() + remaining
                container_stopped = False
                while remaining > 0:
                    container_status = self.get_container_status(
                        container_name, timeout=remaining
                    )
                    status_value = container_status.get("status")
                    lookup_failed = status_value == "error" or bool(
                        container_status.get("error_msg")
                    )
                    container_stopped = not lookup_failed and (
                        not container_status.get("exists", False)
                        or status_value in STOPPED_CONTAINER_STATUSES
                    )

                    if container_stopped or lookup_failed:
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    time.sleep(min(CANCEL_STOP_POLL_SECONDS, remaining))
                    remaining = deadline - time.monotonic()

                if container_stopped:
                    logger.info(
                        f"Container {container_name} stopped while the cancel "
                        f"request for task {task_id} was in flight "
                        f"(exists={container_status.get('exists')}, "
                        f"status={status_value}); treating cancel as successful"
                    )
                    return {
                        "status": "success",
                        "task_ids": task_ids,
                        "containers": containers,
                        "message": (
                            f"Task {task_id} container stopped before the cancel "
                            "request was acknowledged"
                        ),
                    }

                return {
                    "status": "failed",
                    "error_msg": f"Failed to communicate with executor: {str(e)}",
                }

        except Exception as e:
            logger.info(f"Error cancelling task {task_id}: {e}")
            return {"status": "failed", "error_msg": f"Error cancelling task: {str(e)}"}

    def get_executor_count(
        self, label_selector: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Get count of running Docker containers.

        Args:
            label_selector (Optional[str]): Label selector for filtering containers.
                                           If provided, will be used as additional filter.

        Returns:
            Dict[str, Any]: Count result.
        """
        try:
            result = get_running_task_details(label_selector)

            # Maintain API backward compatibility
            if result["status"] == "success":
                result["running"] = len(result.get("task_ids", []))

            return result
        except Exception as e:
            logger.error(f"Error getting executor count: {e}")
            return {
                "status": "failed",
                "error_msg": f"Error getting executor count: {str(e)}",
            }

    def get_current_task_ids(
        self, label_selector: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Get details of currently running tasks.

        Args:
            label_selector (Optional[str]): Label selector for filtering containers.

        Returns:
            Dict[str, Any]: Task details result.
        """
        try:
            return get_running_task_details(label_selector)
        except Exception as e:
            logger.error(f"Error getting current task IDs: {e}")
            return {
                "status": "failed",
                "error_msg": f"Error getting current task IDs: {str(e)}",
            }

    def get_container_address(
        self,
        executor_name: str,
        executor_namespace: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Get container base URL for sandbox proxy.

        This method is called by SandboxManager to get the address for proxying
        requests to the sandbox container.

        Args:
            executor_name: Container name
            executor_namespace: Executor namespace if applicable

        Returns:
            Dict with status and base_url (e.g., http://localhost:8080)
        """
        try:
            port, error_msg = self._get_container_port(executor_name)
            if not port:
                return {
                    "status": "failed",
                    "error_msg": error_msg
                    or f"Container {executor_name} port not available",
                }

            return {
                "status": "success",
                "base_url": f"http://{DEFAULT_DOCKER_HOST}:{port}",
            }
        except Exception as e:
            logger.error(f"Error getting container address for {executor_name}: {e}")
            return {
                "status": "failed",
                "error_msg": f"Error getting container address: {str(e)}",
            }

    def _call_callback(
        self,
        callback,
        task_id,
        subtask_id,
        executor_name,
        progress,
        status,
        error_message=None,
        result=None,
    ):
        """
        Call the provided callback function with task information.

        Args:
            callback (callable): Callback function to call
            task_id: Task identifier
            subtask_id: Subtask identifier
            executor_name (str): Name of the executor
            progress (int): Current progress value
            status (str): Current task status
            error_message (str, optional): Error message if task failed
            result (dict, optional): Result dict with 'value' key for frontend display
        """
        if not callback:
            return

        try:
            callback(
                task_id=task_id,
                subtask_id=subtask_id,
                executor_name=executor_name,
                progress=progress,
                status=status,
                error_message=error_message,
                result=result,
            )
        except Exception as e:
            logger.error(f"Error in callback for task {task_id}: {e}")

    def _report_validation_stage(
        self,
        task: Dict[str, Any],
        stage: str,
        status: str,
        progress: int,
        message: str,
        error_message: Optional[str] = None,
        valid: Optional[bool] = None,
    ) -> None:
        """
        Report validation stage progress to Backend via HTTP call.

        Args:
            task: Task data containing validation_params
            stage: Current validation stage (pulling_image, starting_container, etc.)
            status: Status (running, failed, completed)
            progress: Progress percentage (0-100)
            message: Human-readable message
            error_message: Optional error message
            valid: Optional validation result (True/False/None)
        """
        validation_params = get_metadata_field(task, "validation_params", {})
        validation_id = (
            validation_params.get("validation_id") if validation_params else None
        )

        if not validation_id:
            logger.debug("No validation_id in task, skipping stage report")
            return

        task_api_domain = os.getenv("TASK_API_DOMAIN", "http://localhost:8000")
        update_url = f"{task_api_domain}/api/shells/validation-status/{validation_id}"

        update_payload = {
            "status": "completed" if status == "failed" else stage,
            "stage": message,
            "progress": progress,
            "valid": valid,
            "errorMessage": error_message,
        }

        try:
            with traced_sync_client(timeout=10.0) as client:
                response = client.post(update_url, json=update_payload)
                if response.status_code == 200:
                    logger.info(
                        f"Reported validation stage: {validation_id} -> {stage} ({progress}%)"
                    )
                else:
                    logger.warning(
                        f"Failed to report validation stage: {response.status_code} {response.text}"
                    )
        except Exception as e:
            logger.error(f"Error reporting validation stage: {e}")

    def get_container_status(
        self, executor_name: str, timeout: Optional[float] = None
    ) -> Dict[str, Any]:
        """Get detailed status information for a Docker container.

        This is a wrapper around the utils.get_container_status function
        to implement the Executor interface.

        Args:
            executor_name: Name of the container to check
            timeout: Optional timeout in seconds for the Docker inspect command.

        Returns:
            Dict with the following fields:
                - exists (bool): Whether container exists
                - status (str): Container status (running/exited/paused/etc)
                - oom_killed (bool): Whether container was killed due to OOM
                - exit_code (int): Container exit code (0 = success, 137 = SIGKILL, etc)
                - error_msg (str): Error message if any
        """
        return get_container_status(executor_name, timeout=timeout)

    def get_executor_task_id(self, executor_name: str) -> Optional[str]:
        """Get task_id from container label.

        Args:
            executor_name: Name of the container

        Returns:
            task_id string if found, None otherwise
        """
        from executor_manager.executors.docker.utils import get_container_task_id

        return get_container_task_id(executor_name)

    def task_containers_absent(self, task_id: str) -> bool:
        """Confirm no managed Docker container exists for the task."""
        result = get_running_task_details(
            label_selector=f"task_id={task_id}", include_stopped=True
        )
        # Older containers may lack a type label. Keep them discoverable too.
        return result.get("status") == "success" and not result["containers"]

    def delete_executor_by_task_id(
        self,
        task_id: str,
        *,
        sandbox_only: bool = False,
        can_delete: Callable[[], bool] | None = None,
    ) -> Dict[str, Any]:
        """Delete a Docker container by task_id label (fallback method).

        This is used when the container name is not known or the container
        was not found by name. It searches for containers with the matching
        task_id label and deletes them.

        Args:
            task_id: Task ID to search for
            sandbox_only: Restrict cleanup to sandbox runtimes.

        Returns:
            Dict with status and error_msg if failed
        """
        try:
            # Find containers with the matching task_id label
            result = get_running_task_details(
                label_selector=f"task_id={task_id}", include_stopped=True
            )
            if result.get("status") != "success":
                return {
                    "status": "failed",
                    "error_msg": result.get("error_msg", "Failed to query containers"),
                }

            containers = result.get("containers", [])
            if sandbox_only:
                containers = [c for c in containers if c.get("task_type") == "sandbox"]
            if not containers:
                logger.warning(f"No container found with task_id label '{task_id}'")
                return {
                    "status": "not_found",
                    "error_msg": f"No container found with task_id '{task_id}'",
                }

            deleted_containers = []
            absent_containers = []
            failed_containers = []
            confirmed_container_ids = {}
            for container in containers:
                container_name = container.get("container_name")
                if not container_name:
                    continue
                container_id = container["container_id"]
                if can_delete is not None and not can_delete():
                    failed_containers.append(container_name)
                    break
                delete_result = delete_container(container_id)
                status = delete_result.get("status")
                if status == "success":
                    deleted_containers.append(container_name)
                elif status == "not_found":
                    absent_containers.append(container_name)
                else:
                    failed_containers.append(container_name)
                    continue
                confirmed_container_ids[container_name] = container_id

            outcomes = {
                "deleted_containers": deleted_containers,
                "absent_containers": absent_containers,
                "confirmed_container_ids": confirmed_container_ids,
            }
            if failed_containers:
                return {
                    **outcomes,
                    "status": "failed",
                    "error_msg": f"Failed to delete containers: {', '.join(failed_containers)}",
                }
            if deleted_containers:
                return {**outcomes, "status": "success"}
            return {**outcomes, "status": "not_found"}

        except Exception as e:
            logger.error(f"Error deleting containers by task_id '{task_id}': {e}")
            return {"status": "failed", "error_msg": f"Error: {e}"}
