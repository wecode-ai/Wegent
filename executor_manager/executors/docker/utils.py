#!/usr/bin/env python

# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# -*- coding: utf-8 -*-

"""
Utility functions for Docker executor
"""

import asyncio
import json
import os
import re
import subprocess
from contextlib import suppress
from typing import Optional
from urllib.parse import urlparse

from executor_manager.clients.executor_binding import CALLBACK_TOKEN
from executor_manager.common.config import ROUTE_PREFIX, get_config
from executor_manager.executors.docker.constants import (
    CONTAINER_OWNER,
    DOCKER_CLEANUP_TIMEOUT_SECONDS,
)
from shared.logger import setup_logger
from shared.models.openai_converter import get_metadata_field
from shared.utils.ip_util import get_host_ip, is_ip_address

logger = setup_logger(__name__)


def validation_pull_failure(detail: str) -> tuple[str, str] | None:
    """Classify the lowercased Docker diagnostic without exposing raw stderr."""
    if "repository does not exist or may require" in detail:
        return (
            "image_unavailable",
            "Image not found or access denied. Check the repository, tag and pull permissions.",
        )
    if re.search(
        r"pull access denied|requested access to the resource is denied"
        r"|no basic auth credentials|authentication required|insufficient_scope"
        r"|(?:^|\s)(?:unauthorized|forbidden)\b|status(?: code)?[: ]+40[13]\b",
        detail,
    ):
        return (
            "image_pull_denied",
            "Image pull denied. Check the registry credentials and pull permissions.",
        )
    # A local cache miss is normal. Only a registry lookup can confirm absence.
    if re.search(
        r"manifest unknown|manifest_unknown|name unknown|manifest for \S+ not found"
        r"|failed to resolve reference \S+:(?: \S+:)? not found\b",
        detail,
    ):
        return "image_not_found", "Image not found. Check the repository and tag."
    return None


def build_callback_url(task: dict) -> str:
    """
    Build callback URL for the executor.

    Args:
        task (dict): Task information

    Returns:
        str: Callback URL
    """
    callback_url = os.getenv("CALLBACK_URL", "")
    if get_metadata_field(task, CALLBACK_TOKEN):
        # The Docker-facing address takes precedence over the Manager's URL,
        # which may only be reachable from its own host.
        if not callback_url and not os.getenv("CALLBACK_HOST"):
            callback_url = os.getenv("EXECUTOR_MANAGER_CALLBACK_URL", "")
    else:
        callback_url = get_metadata_field(task, "callback_url", callback_url)
    if not callback_url:
        # Get the host IP that's accessible from containers
        # 127.0.0.1 won't work for container-to-container communication
        callback_host = os.getenv("CALLBACK_HOST", get_host_ip())
        callback_port = os.getenv("CALLBACK_PORT", "8001")

        # Ensure protocol prefix for consistent parsing
        if not callback_host.startswith(("http://", "https://")):
            callback_host = f"http://{callback_host}"

        # Parse the URL components
        parsed = urlparse(callback_host)
        host = parsed.hostname
        port = parsed.port
        scheme = parsed.scheme

        # Only add port for IP addresses without port; preserve domain names as-is
        if is_ip_address(host) and not port:
            netloc = f"{host}:{callback_port}"
        else:
            netloc = parsed.netloc  # Preserve original domain/port

        callback_url = f"{scheme}://{netloc}{ROUTE_PREFIX}/callback"

    return callback_url


def check_container_ownership(container_name: str) -> bool:
    """Check whether the exact container name belongs to this manager."""
    try:
        return find_owned_container_id(container_name) is not None
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        logger.warning("Docker ownership lookup failed: %s", type(error).__name__)
        return False


def find_owned_container_id(
    container_name: str, *, allow_id: bool = False
) -> Optional[str]:
    """Resolve an owned container by exact name or, when allowed, full ID."""
    lookup_by_id = allow_id and re.fullmatch(r"[0-9a-f]{64}", container_name)
    check_cmd = [
        "docker",
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        f"{'id' if lookup_by_id else 'name'}={container_name}",
        "--filter",
        "label=owner=executor_manager",
        "--format",
        "{{.Names}}|{{.ID}}",
    ]
    check_result = subprocess.run(
        check_cmd, check=True, capture_output=True, text=True, timeout=15
    )
    for line in check_result.stdout.splitlines():
        name, _, container_id = line.partition("|")
        if (container_id if lookup_by_id else name) == container_name:
            if not re.fullmatch(r"[0-9a-f]{64}", container_id):
                raise RuntimeError("Docker returned incomplete container identity")
            return container_id
    return None


def delete_container(container_name: str) -> dict:
    """
    Stop and remove a Docker container.

    Args:
        container_name (str): Name of the container to delete

    Returns:
        dict: Result with status and optional error message
    """
    try:
        subprocess.run(
            ["docker", "stop", "--", container_name],
            capture_output=True,
            text=True,
            timeout=DOCKER_CLEANUP_TIMEOUT_SECONDS,
        )
        subprocess.run(
            ["docker", "rm", "--", container_name],
            check=True,
            capture_output=True,
            text=True,
            timeout=DOCKER_CLEANUP_TIMEOUT_SECONDS,
        )
        logger.info(f"Deleted Docker container '{container_name}'")
        return {"status": "success"}
    except subprocess.CalledProcessError as e:
        if _container_absent_after_delete(container_name):
            return {"status": "not_found"}
        logger.error(f"Docker error deleting container '{container_name}': {e.stderr}")
        return {"status": "failed", "error_msg": f"Docker error: {e.stderr}"}
    except Exception as e:
        logger.error(f"Error deleting Docker container '{container_name}': {e}")
        return {"status": "failed", "error_msg": f"Error: {e}"}


def _container_absent_after_delete(container_name: str) -> bool:
    if not re.fullmatch(r"[0-9a-f]{64}", container_name):
        return get_container_status(container_name).get("status") == "not_found"
    try:
        result = subprocess.run(
            ["docker", "ps", "-aq", "--no-trunc", "--filter", f"id={container_name}"],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return not result.stdout.strip()


def pause_container(container_name: str) -> dict:
    """
    Pause a running Docker container (E2B standard).

    This preserves the container state without consuming CPU resources.

    Args:
        container_name (str): Name of the container to pause

    Returns:
        dict: Result with status and optional error message
    """
    try:
        # Check ownership first
        if not check_container_ownership(container_name):
            return {
                "status": "failed",
                "error_msg": f"Container '{container_name}' not found or not owned by executor_manager",
            }

        cmd = ["docker", "pause", container_name]
        subprocess.run(cmd, check=True, capture_output=True)
        logger.info(f"Paused Docker container '{container_name}'")
        return {"status": "success"}
    except subprocess.CalledProcessError as e:
        error_msg = e.stderr.decode() if hasattr(e.stderr, "decode") else str(e.stderr)
        logger.error(f"Docker error pausing container '{container_name}': {error_msg}")
        return {"status": "failed", "error_msg": f"Docker error: {error_msg}"}
    except Exception as e:
        logger.error(f"Error pausing Docker container '{container_name}': {e}")
        return {"status": "failed", "error_msg": f"Error: {e}"}


def unpause_container(container_name: str) -> dict:
    """
    Resume (unpause) a paused Docker container (E2B standard).

    Args:
        container_name (str): Name of the container to unpause

    Returns:
        dict: Result with status and optional error message
    """
    try:
        # Check ownership first
        if not check_container_ownership(container_name):
            return {
                "status": "failed",
                "error_msg": f"Container '{container_name}' not found or not owned by executor_manager",
            }

        cmd = ["docker", "unpause", container_name]
        subprocess.run(cmd, check=True, capture_output=True)
        logger.info(f"Unpaused Docker container '{container_name}'")
        return {"status": "success"}
    except subprocess.CalledProcessError as e:
        error_msg = e.stderr.decode() if hasattr(e.stderr, "decode") else str(e.stderr)
        logger.error(
            f"Docker error unpausing container '{container_name}': {error_msg}"
        )
        return {"status": "failed", "error_msg": f"Docker error: {error_msg}"}
    except Exception as e:
        logger.error(f"Error unpausing Docker container '{container_name}': {e}")
        return {"status": "failed", "error_msg": f"Error: {e}"}


def _build_docker_ps_command(label_selector: str = None) -> list:
    """
    Build docker ps command with appropriate filters.

    Args:
        label_selector (str, optional): Additional label selector

    Returns:
        list: Command arguments list
    """
    cmd = ["docker", "ps", "--filter", "label=owner=executor_manager"]

    if label_selector:
        cmd.extend(["--filter", f"label={label_selector}"])

    cmd.extend(["--format", "{{.Names}}"])
    return cmd


def count_running_containers(label_selector: str = None) -> dict:
    """
    Count running Docker containers with owner=executor_manager label.

    Args:
        label_selector (str, optional): Additional label selector for filtering

    Returns:
        dict: Result with status, count and optional error message
    """
    try:
        cmd = _build_docker_ps_command(label_selector)
        result = subprocess.run(cmd, check=True, capture_output=True, text=True)

        # Count non-empty lines in output
        container_count = sum(1 for line in result.stdout.split("\n") if line.strip())

        logger.info(
            f"Found {container_count} running containers with owner=executor_manager"
        )
        return {"status": "success", "count": container_count}

    except Exception as e:
        error_msg = getattr(e, "stderr", str(e))
        logger.error(f"Error listing Docker containers: {error_msg}")
        return {"status": "failed", "error_msg": f"Error: {error_msg}", "count": 0}


def get_running_task_details(
    label_selector: str = None,
    *,
    include_stopped: bool = False,
    container_id: Optional[str] = None,
) -> dict:
    """
    Get detailed information about running tasks from Docker containers.

    This function retrieves task_id, subtask_id, and subtask_next_id from
    running containers to determine which tasks are currently executing.

    Args:
        label_selector (str, optional): Additional label selector for filtering
        include_stopped: Include exited containers for runtime cleanup.
        container_id: Limit the lookup to a specific container.

    Returns:
        dict: Result with status, task_details and optional error message
    """
    try:
        # Base command with owner filter
        cmd = ["docker", "ps", "--filter", "label=owner=executor_manager"]
        if include_stopped:
            cmd.extend(["--all", "--no-trunc"])

        # Add additional label selector if provided
        if label_selector:
            cmd.extend(["--filter", f"label={label_selector}"])
        if container_id:
            cmd.extend(["--filter", f"id={container_id}"])

        # Format to get task_id, subtask_id, subtask_next_id and container name
        # Using go template formatting to get multiple fields
        cmd.extend(
            [
                "--format",
                '{{.Label "task_id"}}|{{.Label "subtask_id"}}|{{.Label "subtask_next_id"}}|{{.Label "aigc.weibo.com/task-type"}}|{{.Names}}',
            ]
        )
        if include_stopped:
            cmd[-1] += "|{{.ID}}"

        result = subprocess.run(
            cmd,
            check=True,
            capture_output=True,
            text=True,
            timeout=DOCKER_CLEANUP_TIMEOUT_SECONDS,
        )

        # Process container information
        containers = []
        task_map = {}

        for line in result.stdout.split("\n"):
            if not line.strip():
                continue

            parts = line.strip().split("|")

            if include_stopped and (
                len(parts) != 6
                or not parts[4]
                or not re.fullmatch(r"[0-9a-f]{64}", parts[5])
            ):
                return {
                    "status": "failed",
                    "error_msg": "Docker returned incomplete container identity",
                }
            if len(parts) >= 5:
                task_id = parts[0]
                subtask_id = parts[1]
                subtask_next_id = parts[2]
                task_type = parts[3] if parts[3] else "online"
                container_name = parts[4]

                container_info = {
                    "task_id": task_id,
                    "subtask_id": subtask_id,
                    "container_name": container_name,
                    "subtask_next_id": subtask_next_id,
                    "task_type": task_type,
                }
                if include_stopped:
                    container_info["container_id"] = parts[5]

                containers.append(container_info)

                # Group by task_id
                if task_id not in task_map:
                    task_map[task_id] = []
                task_map[task_id].append(container_info)

        # Determine which tasks are still running
        running_task_ids = []
        for task_id, task_containers in task_map.items():
            # Check if any container for this task has an empty subtask_next_id

            has_completed = False
            has_completed = any(
                container.get("subtask_next_id") == "" for container in task_containers
            )

            if not has_completed:
                running_task_ids.append(task_id)

        logger.info(
            f"Found {len(running_task_ids)} running tasks with owner=executor_manager"
        )
        return {
            "status": "success",
            "task_ids": running_task_ids,
            "containers": containers,
        }

    except Exception as e:
        error_msg = getattr(e, "stderr", str(e))
        logger.error(f"Error getting task details from Docker containers: {error_msg}")
        return {
            "status": "failed",
            "error_msg": f"Error: {error_msg}",
            "task_ids": [],
            "containers": [],
        }


def get_container_ports(container_name: str) -> dict:
    """
    Get port mappings for a specific container by name.

    Args:
        container_name (str): Name of the container

    Returns:
        dict: Result with status, ports information and optional error message
    """
    try:
        # Check if container exists and is owned by executor_manager
        container_id = find_owned_container_id(container_name, allow_id=True)
        if container_id is None:
            return {
                "status": "failed",
                "error_msg": f"Container '{container_name}' not found or not owned by executor_manager",
                "ports": [],
            }

        # Get ports information for the specific container
        cmd = [
            "docker",
            "ps",
            "--filter",
            f"id={container_id}",
            "--format",
            "{{.Ports}}",
        ]
        result = subprocess.run(
            cmd, check=True, capture_output=True, text=True, timeout=15
        )

        # Parse port information
        ports = []
        port_pattern = r"0\.0\.0\.0:(\d+)->(\d+)/(\w+)"

        for line in result.stdout.splitlines():
            if line.strip():
                matches = re.findall(port_pattern, line)
                for match in matches:
                    host_port, container_port, protocol = match
                    ports.append(
                        {
                            "host_port": int(host_port),
                            "container_port": int(container_port),
                            "protocol": protocol,
                        }
                    )

        logger.info(
            f"Retrieved port mappings for container '{container_name}': {ports}"
        )
        return {"status": "success", "ports": ports}

    except subprocess.CalledProcessError as e:
        error_msg = e.stderr or str(e)
        logger.error(
            f"Docker error getting ports for container '{container_name}': {error_msg}"
        )
        return {
            "status": "failed",
            "error_msg": f"Docker error: {error_msg}",
            "ports": [],
        }
    except Exception as e:
        logger.error(f"Error getting ports for container '{container_name}': {e}")
        return {"status": "failed", "error_msg": f"Error: {e}", "ports": []}


def inspect_reports_missing_container(error: str) -> bool:
    error = error.lower()
    return "no such object" in error or "no such container" in error


def get_container_status(container_name: str, timeout: Optional[float] = None) -> dict:
    """
    Get detailed status information for a specific container.

    This function retrieves container state including:
    - Whether container exists
    - Running/Exited/etc status
    - OOMKilled flag (indicates Out Of Memory kill)
    - Exit code

    Args:
        container_name (str): Name of the container to check
        timeout: Optional timeout in seconds for the Docker inspect command.

    Returns:
        dict: Container status with the following fields:
            - exists (bool): Whether container exists
            - status (str): Container status (running/exited/paused/etc)
            - oom_killed (bool): Whether container was killed due to OOM
            - exit_code (int): Container exit code (0 = success, 137 = SIGKILL, etc)
            - error_msg (str): Error message if any
    """
    try:
        # Use docker inspect to get detailed container state
        cmd = [
            "docker",
            "inspect",
            "--format",
            "{{.State.Status}}|{{.State.OOMKilled}}|{{.State.ExitCode}}",
            container_name,
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)

        if result.returncode != 0:
            # Container doesn't exist or other error
            if inspect_reports_missing_container(result.stderr):
                return {
                    "exists": False,
                    "status": "not_found",
                    "oom_killed": False,
                    "exit_code": -1,
                    "error_msg": None,
                }
            return {
                "exists": False,
                "status": "error",
                "oom_killed": False,
                "exit_code": -1,
                "error_msg": result.stderr.strip(),
            }

        # Parse the output: status|oom_killed|exit_code
        output = result.stdout.strip()
        parts = output.split("|")

        if len(parts) >= 3:
            status = parts[0]
            oom_killed = parts[1].lower() == "true"
            try:
                exit_code = int(parts[2])
            except ValueError:
                exit_code = -1

            return {
                "exists": True,
                "status": status,
                "oom_killed": oom_killed,
                "exit_code": exit_code,
                "error_msg": None,
            }
        else:
            return {
                "exists": True,
                "status": "unknown",
                "oom_killed": False,
                "exit_code": -1,
                "error_msg": f"Unexpected output format: {output}",
            }

    except subprocess.TimeoutExpired as e:
        error_msg = f"Docker inspect timed out after {e.timeout} seconds"
        logger.warning("Status lookup for '%s' failed: %s", container_name, error_msg)
    except Exception as e:
        error_msg = str(e)
        logger.error(f"Error getting container status for '{container_name}': {e}")

    return {
        "exists": False,
        "status": "error",
        "oom_killed": False,
        "exit_code": -1,
        "error_msg": error_msg,
    }


async def renew_running_docker_callback_bindings() -> None:
    """Reconcile Redis leases from running, locally managed Docker executors."""
    ttl = get_config().executor.executor_binding_ttl
    # Scheduled at most every TTL / 3. Leave enough time for a second pass
    # within the original lease when one scheduled pass runs out of time.
    try:
        await asyncio.wait_for(
            _renew_running_docker_callback_bindings(), min(60, ttl / 4)
        )
    except asyncio.TimeoutError:
        logger.warning("Docker callback lease renewal exceeded its time budget")


async def _renew_running_docker_callback_bindings() -> None:
    from executor_manager.services.sandbox.repository import get_sandbox_repository

    try:
        listing = await _read_docker_renewal_output(
            ["docker", "ps", "--filter", f"label=owner={CONTAINER_OWNER}", "--quiet"],
            check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        logger.warning(
            "Could not list Docker executors for callback renewal: %s",
            type(error).__name__,
        )
        return

    containers = listing.split()
    if not containers:
        return
    repository = get_sandbox_repository()
    for offset in range(0, len(containers), 100):
        bindings = await _inspect_docker_callback_bindings(
            containers[offset : offset + 100]
        )
        if bindings:
            await repository.renew_docker_callback_bindings(bindings)


async def _read_docker_renewal_output(
    command: list[str], *, check: bool = False
) -> str:
    process = await asyncio.create_subprocess_exec(
        *command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
    )
    try:
        stdout, _ = await process.communicate()
    except asyncio.CancelledError:
        with suppress(ProcessLookupError):
            process.kill()
        await process.communicate()
        raise
    if check and process.returncode:
        raise subprocess.CalledProcessError(process.returncode, command)
    return stdout.decode(errors="replace")


async def _inspect_docker_callback_bindings(
    containers: list[str],
) -> list[tuple[int, str, str, str, bool]]:
    template = (
        '{{.State.Running}} {{.Id}} {{.Name}} {{index .Config.Labels "owner"}} '
        '{{index .Config.Labels "task_id"}} {{json .Config.Env}}'
    )
    try:
        stdout = await _read_docker_renewal_output(
            ["docker", "container", "inspect", "--format", template, *containers],
        )
    except (OSError, subprocess.SubprocessError) as error:
        logger.warning(
            "Could not inspect Docker executors for callback renewal: %s",
            type(error).__name__,
        )
        return []

    bindings = []
    for line in stdout.splitlines():
        fields = line.split(maxsplit=5)
        if len(fields) != 6:
            continue
        running, container_id, name, owner, task_id, environment = fields
        if (
            running != "true"
            or owner != CONTAINER_OWNER
            or not re.fullmatch(r"[0-9a-f]{64}", container_id)
            or not task_id.removeprefix("-").isdecimal()
        ):
            continue
        try:
            entries = json.loads(environment) or []
        except json.JSONDecodeError:
            continue
        # The heartbeat type identifies sandboxes created before the scope marker.
        sandbox = "EXECUTOR_CALLBACK_SCOPE=sandbox" in entries or (
            "EXECUTOR_CALLBACK_SCOPE=task" not in entries
            and "HEARTBEAT_TYPE=sandbox" in entries
        )
        for entry in entries:
            key, _, token = entry.partition("=")
            if key == "EXECUTOR_CALLBACK_TOKEN" and re.fullmatch(
                r"[0-9a-f]{64}", token
            ):
                bindings.append(
                    (
                        int(task_id),
                        name.removeprefix("/"),
                        token,
                        container_id,
                        sandbox,
                    )
                )
                break
    return bindings


def get_container_task_id(container_name: str) -> Optional[str]:
    """Read the task ID from the container label."""
    try:
        cmd = [
            "docker",
            "inspect",
            "--format",
            '{{index .Config.Labels "task_id"}}',
            container_name,
        ]
        result = subprocess.run(cmd, capture_output=True, text=True)

        if result.returncode == 0:
            task_id = result.stdout.strip()
            if task_id and task_id != "<no value>":
                return task_id
        return None
    except Exception as e:
        logger.warning(f"Error getting task_id for container '{container_name}': {e}")
        return None


if __name__ == "__main__":
    print(get_running_task_details())
