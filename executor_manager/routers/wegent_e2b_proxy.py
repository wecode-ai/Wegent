# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Private protocol proxy router for executor_manager.

This module implements the private protocol for E2B SDK that uses path-based routing
instead of subdomain-based routing:

Original E2B format:  <port>-<sandboxID>.E2B_DOMAIN
Private protocol:     E2B_DOMAIN/executor-manager/e2b/proxy/<sandboxID>/<port>/<path>

This allows deployments without wildcard DNS and certificates.

For sandbox tasks (metadata.task_type == "sandbox"), requests are forwarded
to the existing executor task dispatch endpoint (/api/tasks/execute).
"""

import asyncio
import json
import os
import time
from contextlib import nullcontext
from typing import Awaitable

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from executor_manager.common.config import ROUTE_PREFIX, get_config
from executor_manager.services.sandbox import (
    SandboxExecutionStorageError,
    get_sandbox_manager,
)
from executor_manager.services.sandbox.manager import (
    SandboxLifecycleUnavailable,
    SandboxWorkspaceWriteUnavailable,
)
from shared.logger import setup_logger

logger = setup_logger(__name__)

router = APIRouter(tags=["sandbox-proxy"])

SANDBOX_PROXY_REQUEST_TIMEOUT_SECONDS = 60.0
SANDBOX_PROXY_CONNECT_TIMEOUT_SECONDS = 10.0
SANDBOX_PROCESS_START_DEFAULT_READ_SECONDS = 1800.0
SANDBOX_PROCESS_START_RESPONSE_GRACE_SECONDS = 5.0
PROCESS_START_PATH = "process.Process/Start"
WORKSPACE_WRITE_PATHS = {"files", "filesystem.Filesystem/MakeDir"}


def _sandbox_proxy_timeout(path: str, deadline_ms: str = "") -> httpx.Timeout:
    """Return a proxy timeout that covers the full response for the route."""
    read_timeout = SANDBOX_PROXY_REQUEST_TIMEOUT_SECONDS
    if path == PROCESS_START_PATH:
        read_timeout = SANDBOX_PROCESS_START_DEFAULT_READ_SECONDS
        # Connect deadlines are unsigned integers of at most 10 ASCII digits.
        # envd validates the header and enforces the deadline, including zero.
        if len(deadline_ms) <= 10 and deadline_ms.isascii() and deadline_ms.isdecimal():
            read_timeout = (
                int(deadline_ms) / 1000 + SANDBOX_PROCESS_START_RESPONSE_GRACE_SECONDS
            )
    return httpx.Timeout(
        connect=SANDBOX_PROXY_CONNECT_TIMEOUT_SECONDS,
        read=read_timeout,
        write=SANDBOX_PROXY_REQUEST_TIMEOUT_SECONDS,
        pool=SANDBOX_PROXY_CONNECT_TIMEOUT_SECONDS,
    )


def _proxy_timeout_phase(error: httpx.TimeoutException) -> str:
    match error:
        case httpx.ConnectTimeout():
            return "connect"
        case httpx.ReadTimeout():
            return "read"
        case httpx.WriteTimeout():
            return "write"
        case httpx.PoolTimeout():
            return "pool"
        case _:
            return "unknown"


async def _find_sandbox_by_e2b_id(manager, e2b_sandbox_id: str):
    """Find sandbox by E2B sandbox ID in metadata.

    Searches through active sandboxes for one with matching e2b_sandbox_id
    in metadata.

    Args:
        manager: SandboxManager instance
        e2b_sandbox_id: E2B format sandbox UUID

    Returns:
        Sandbox if found, None otherwise
    """
    repository = manager._repository
    sandbox_ids = repository.get_active_sandbox_ids()

    for sandbox_id in sandbox_ids:
        sandbox = repository.load_sandbox(sandbox_id)
        if sandbox and sandbox.metadata.get("e2b_sandbox_id") == e2b_sandbox_id:
            return sandbox

    return None


async def _get_sandbox_info(sandbox_id: str) -> tuple:
    """Get sandbox info including base_url and metadata.

    Args:
        sandbox_id: E2B sandbox UUID

    Returns:
        Tuple of (base_url, sandbox) for the container
    """
    manager = get_sandbox_manager()

    # Find sandbox by e2b_sandbox_id
    sandbox = await _find_sandbox_by_e2b_id(manager, sandbox_id)
    if sandbox is not None:
        sandbox = await manager.get_sandbox(
            sandbox.sandbox_id, check_health=True, expected_runtime=sandbox
        )
    else:
        # Fallback: try direct lookup
        sandbox = await manager.get_sandbox(sandbox_id, check_health=True)

    if sandbox is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "not_found", "message": f"Sandbox {sandbox_id} not found"},
        )

    # Get container base_url from sandbox
    base_url = sandbox.base_url
    if not base_url:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "unavailable",
                "message": f"Sandbox {sandbox_id} not available",
            },
        )

    return base_url, sandbox


async def _touch_sandbox_activity(sandbox) -> None:
    """Refresh sandbox activity for proxied SDK calls."""
    refreshed, error = await get_sandbox_manager().refresh_sandbox_activity(
        sandbox.sandbox_id, expected_runtime=sandbox
    )
    if refreshed is None:
        raise HTTPException(
            status_code=503,
            detail={"code": "unavailable", "message": error},
        )


async def _await_workspace_write(request: Awaitable[httpx.Response]) -> httpx.Response:
    """Keep lease renewal running until a forwarded write settles."""
    worker = asyncio.ensure_future(request)
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if not worker.cancelled():
            worker.exception()
        raise


@router.api_route(
    "/{sandbox_id}/{port:int}/{path:path}",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"],
)
async def proxy_to_sandbox(sandbox_id: str, port: int, path: str, request: Request):
    """Proxy requests to sandbox container.

    This endpoint proxies HTTP requests to the sandbox container using path-based
    routing instead of subdomain-based routing.

    URL format: {ROUTE_PREFIX}/e2b/proxy/<sandboxID>/<port>/<path>

    For sandbox tasks (metadata.task_type == "sandbox"), requests to /execute
    are transformed and forwarded to the executor's task dispatch endpoint.

    Examples:
        {ROUTE_PREFIX}/e2b/proxy/abc123/49983/execute -> http://container_host:mapped_port/execute
        {ROUTE_PREFIX}/e2b/proxy/abc123/49999/contexts -> http://container_host:mapped_port/contexts

    Args:
        sandbox_id: E2B sandbox UUID
        port: Target port inside container (e.g., 49983 for envd, 49999 for code server)
        path: Path to forward to container
        request: Original HTTP request

    Returns:
        Proxied response from container
    """
    logger.info(
        f"[SandboxProxy] Proxy request received: sandbox_id={sandbox_id}, port={port}, path={path}"
    )
    proxy_timeout = _sandbox_proxy_timeout(
        path, request.headers.get("connect-timeout-ms", "")
    )

    try:
        # Get sandbox info including metadata
        base_url, sandbox = await _get_sandbox_info(sandbox_id)
        body = await request.body()
        workspace_write = request.method == "POST" and path in WORKSPACE_WRITE_PATHS
        if not workspace_write:
            await _touch_sandbox_activity(sandbox)

        # Check if this is a sandbox task
        task_type = sandbox.metadata.get("task_type")
        is_sandbox = task_type == "sandbox"

        logger.info(
            f"[SandboxProxy] Sandbox metadata: task_type={task_type}, is_sandbox={is_sandbox}"
        )

        # For sandbox tasks, transform the request for executor's task dispatch endpoint
        if is_sandbox and path == "execute" and request.method == "POST":
            return await _proxy_sandbox_execute(base_url, sandbox, body, request)

        # Regular proxy for non-sandbox tasks or non-execute paths
        target_url = f"{base_url}/{path}"

        # Get query string
        query_string = str(request.query_params)
        if query_string:
            target_url = f"{target_url}?{query_string}"

        logger.info(f"[SandboxProxy] Proxying {request.method} {path} -> {target_url}")

        # Forward headers (exclude hop-by-hop headers)
        excluded_headers = {
            "host",
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailers",
            "transfer-encoding",
            "upgrade",
        }
        headers = {
            key: value
            for key, value in request.headers.items()
            if key.lower() not in excluded_headers
        }

        # Make request to container
        async def forward() -> httpx.Response:
            write_scope = (
                get_sandbox_manager().sandbox_workspace_write(sandbox)
                if workspace_write
                else nullcontext()
            )
            async with write_scope, httpx.AsyncClient(timeout=proxy_timeout) as client:
                return await client.request(
                    method=request.method, url=target_url, headers=headers, content=body
                )

        response = (
            await _await_workspace_write(forward())
            if workspace_write
            else await forward()
        )

        # Check if response is streaming
        content_type = response.headers.get("content-type", "")
        is_streaming = (
            "text/event-stream" in content_type
            or "application/x-ndjson" in content_type
            or response.headers.get("transfer-encoding") == "chunked"
        )

        if is_streaming:
            # For streaming responses, return StreamingResponse
            async def stream_response():
                async for chunk in response.aiter_bytes():
                    yield chunk

            return StreamingResponse(
                stream_response(),
                status_code=response.status_code,
                headers=dict(response.headers),
                media_type=content_type,
            )
        else:
            # For regular responses, return directly
            return StreamingResponse(
                iter([response.content]),
                status_code=response.status_code,
                headers=dict(response.headers),
                media_type=content_type or "application/json",
            )

    except HTTPException:
        raise
    except SandboxWorkspaceWriteUnavailable as e:
        raise HTTPException(
            status_code=503,
            detail={"code": "unavailable", "message": str(e)},
        ) from e
    except httpx.ConnectError as e:
        logger.error(f"[SandboxProxy] Connection failed to sandbox {sandbox_id}: {e}")
        raise HTTPException(
            status_code=503,
            detail={
                "code": "connection_failed",
                "message": f"Failed to connect to sandbox: {str(e)}",
            },
        )
    except httpx.TimeoutException as e:
        timeout_phase = _proxy_timeout_phase(e)
        timeout_seconds = getattr(proxy_timeout, timeout_phase, None)
        logger.error(
            "[SandboxProxy] Sandbox request timed out: sandbox_id=%s "
            "method=%s path=%s phase=%s timeout_seconds=%s",
            sandbox_id,
            request.method,
            path,
            timeout_phase,
            timeout_seconds,
        )
        message = f"Sandbox request {request.method} {path} timed out"
        if timeout_seconds is not None:
            message += (
                f" after {timeout_seconds:g} seconds during the {timeout_phase} phase"
            )
        detail = {
            "code": "timeout",
            "phase": timeout_phase,
            "timeout_seconds": timeout_seconds,
            "message": message,
        }
        if path == PROCESS_START_PATH:
            # The E2B Connect client reads top-level errors on non-200 responses.
            return JSONResponse(
                status_code=504,
                content={**detail, "code": "deadline_exceeded"},
            )
        raise HTTPException(status_code=504, detail=detail) from e
    except httpx.RequestError as e:
        logger.exception(
            "[SandboxProxy] Transport error for sandbox %s type=%s",
            sandbox_id,
            type(e).__name__,
        )
        raise HTTPException(
            status_code=502,
            detail={
                "code": "sandbox_transport_error",
                "message": f"{type(e).__name__}: {str(e)}".strip(),
            },
        ) from e
    except Exception as e:
        logger.exception(
            "[SandboxProxy] Proxy error for sandbox %s type=%s",
            sandbox_id,
            type(e).__name__,
        )
        raise HTTPException(
            status_code=500,
            detail={
                "code": "proxy_error",
                "message": f"{type(e).__name__}: {str(e)}".strip(),
            },
        )


async def _proxy_sandbox_execute(
    base_url: str, sandbox, body: bytes, _request: Request
):
    """Proxy execute request for sandbox tasks with polling mode.

    For sandbox tasks, instead of waiting for execution to complete,
    we immediately return a task_url for the client to query results.
    This maintains service decoupling and allows independent deployment.

    E2B SDK run_code() sends:
    {
        "code": "<JSON string or plain text>",
        "context_id": "...",
        "language": "python",
        "env_vars": {...}
    }

    For sandbox tasks, the "code" field should be a JSON string containing:
    {
        "task_prompt": "任务描述",
        "subtask_id": 456,
        "workspace_ref": "workspace-123",
        "timeout": 600,
        "bot_config": {...}
    }

    Args:
        base_url: Container base URL (e.g., http://localhost:8080)
        sandbox: Sandbox object with metadata
        body: Original request body (E2B execute format)
        request: Original HTTP request

    Returns:
        StreamingResponse with E2B standard NDJSON format containing task_url
    """
    try:
        # Parse E2B execute request
        e2b_request = json.loads(body) if body else {}
        logger.info(f"[SandboxProxy] Sandbox execute request: {e2b_request}")

        # Get the "code" field which should be a JSON string for sandbox tasks
        code_field = e2b_request.get("code", "")

        # Try to parse "code" as JSON to extract sandbox parameters
        try:
            sandbox_params = json.loads(code_field)
            task_prompt = sandbox_params.get("task_prompt", code_field)
            subtask_id = sandbox_params.get("subtask_id")
            workspace_ref = sandbox_params.get("workspace_ref")
            timeout = sandbox_params.get("timeout", 600)
            bot_config = sandbox_params.get("bot_config")
        except (json.JSONDecodeError, TypeError):
            # If "code" is not JSON, treat it as plain task_prompt
            task_prompt = code_field
            subtask_id = None
            workspace_ref = None
            timeout = 600
            bot_config = None

        # Auto-generate subtask_id if not provided
        if subtask_id is None:
            subtask_id = int(time.time() * 1000)
            logger.info(f"[SandboxProxy] Auto-generated subtask_id: {subtask_id}")

        # Get sandbox identifiers - use task_id for internal operations
        task_id = sandbox.metadata.get("task_id")
        sandbox_id = str(task_id) if task_id else str(sandbox.sandbox_id)
        e2b_sandbox_id = sandbox.metadata.get("e2b_sandbox_id", sandbox_id)

        logger.info(
            f"[SandboxProxy] Creating execution: sandbox_id={sandbox_id}, "
            f"subtask_id={subtask_id}, task_id={task_id}"
        )

        # Create execution record (this also starts the execution in background)
        manager = get_sandbox_manager()
        logger.info(
            f"[SandboxProxy] Calling create_execution with sandbox_id={sandbox_id}, "
            f"subtask_id={subtask_id}, timeout={timeout}"
        )
        execution, error = await manager.create_execution(
            sandbox_id=sandbox_id,
            prompt=task_prompt,
            timeout=timeout,
            expected_runtime=sandbox,
            metadata={
                "subtask_id": subtask_id,
                "workspace_ref": workspace_ref,
                "bot_config": bot_config,
                "task_type": "sandbox",
            },
        )
        logger.info(
            f"[SandboxProxy] create_execution result: execution={execution}, error={error}"
        )

        if error:
            logger.error(f"[SandboxProxy] Failed to create execution: {error}")
            return _error_response(
                "execution_create_failed",
                error,
                status_code=(
                    503 if isinstance(error, SandboxLifecycleUnavailable) else 200
                ),
            )

        # Build task_url for client to query results
        # Get base URL from environment variable for flexibility
        external_url = os.getenv(
            "EXECUTOR_MANAGER_EXTERNAL_URL", "http://localhost:8001"
        )

        task_url = f"{external_url}{ROUTE_PREFIX}/sandboxes/{sandbox_id}/executions/{subtask_id}"

        # E2B NDJSON format response
        result_payload = {
            "task_url": task_url,
            "sandbox_id": sandbox_id,
            "e2b_sandbox_id": e2b_sandbox_id,
            "task_id": task_id,
            "subtask_id": subtask_id,
            "execution_id": execution.execution_id,
            "status": "pending",
            "message": "Task submitted. Poll the task_url for results.",
        }

        logger.info(f"[SandboxProxy] Execution created, returning task_url: {task_url}")

        async def generate_response():
            yield json.dumps(
                {
                    "type": "result",
                    "text": json.dumps(result_payload),
                    "is_main_result": True,
                }
            ) + "\n"
            yield json.dumps({"type": "end_of_execution"}) + "\n"

        return StreamingResponse(
            generate_response(),
            media_type="application/x-ndjson",
        )

    except json.JSONDecodeError as e:
        logger.error(f"[SandboxProxy] Failed to parse execute request: {e}")
        return _error_response("invalid_request", f"Invalid JSON: {str(e)}")
    except SandboxExecutionStorageError as exc:
        return _error_response(
            "execution_storage_unavailable", str(exc), status_code=503
        )
    except Exception as e:
        logger.error(f"[SandboxProxy] Sandbox proxy error: {e}")
        return _error_response("proxy_error", str(e))


def _error_response(code: str, message: str, *, status_code: int = 200):
    """Generate E2B standard error response in NDJSON format."""

    async def generate():
        yield json.dumps(
            {"type": "error", "name": code, "value": message, "traceback": ""}
        ) + "\n"
        yield json.dumps({"type": "end_of_execution"}) + "\n"

    return StreamingResponse(
        generate(), status_code=status_code, media_type="application/x-ndjson"
    )
