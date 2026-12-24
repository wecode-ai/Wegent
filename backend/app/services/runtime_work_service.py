# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Service for Project -> Device Workspace -> LocalTask runtime work trees."""

import asyncio
import json
import logging
import posixpath
import re
import time
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from hashlib import sha256
from types import SimpleNamespace
from typing import Any, Iterator, Optional
from urllib.parse import urlparse
from uuid import uuid4

from fastapi import HTTPException, status
from pydantic import ValidationError
from redis.exceptions import RedisError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.constants import CLIENT_ORIGIN_WEWORK
from app.db.session import get_db_session
from app.models.im_session import IMPrivateSession
from app.models.kind import Kind
from app.models.project import Project
from app.models.subtask_context import ContextStatus, ContextType, SubtaskContext
from app.models.task import TaskResource
from app.models.user import User
from app.schemas.delivery import LoopItemTaskBind
from app.schemas.device import DeviceType
from app.schemas.project import ProjectConfig
from app.schemas.runtime_transcript_transport import RuntimeTranscriptChunkResponse
from app.schemas.runtime_work import (
    ArchivedConversationItem,
    ArchivedConversationProjectGroup,
    ArchivedConversationsListRequest,
    ArchivedConversationsListResponse,
    DeviceWorkspacePrepareRequest,
    DeviceWorkspacePrepareResponse,
    DeviceWorkspaceResponse,
    DeviceWorkspaceUpsert,
    LocalTaskSummary,
    RuntimeArchivedConversationBulkRequest,
    RuntimeArchivedConversationBulkResponse,
    RuntimeArchiveProjectConversationsRequest,
    RuntimeDeviceWorkspace,
    RuntimeFileChangesRevertRequest,
    RuntimeFileChangesRevertResponse,
    RuntimeGlobalIMNotificationUpdateRequest,
    RuntimeGuidanceRequest,
    RuntimeGuidanceResponse,
    RuntimeIMNotificationSession,
    RuntimeIMNotificationSettingsResponse,
    RuntimeModelSelection,
    RuntimeProjectRef,
    RuntimeProjectSpaceBinding,
    RuntimeProjectWork,
    RuntimeSendRequest,
    RuntimeSendResponse,
    RuntimeSessionReadRequest,
    RuntimeSupervisorCreateInput,
    RuntimeTaskAddress,
    RuntimeTaskArchiveRequest,
    RuntimeTaskArchiveResponse,
    RuntimeTaskCancelResponse,
    RuntimeTaskCreatePayload,
    RuntimeTaskCreateRequest,
    RuntimeTaskCreateResponse,
    RuntimeTaskForkRequest,
    RuntimeTaskForkResponse,
    RuntimeTaskIMNotificationSubscription,
    RuntimeTaskIMNotificationSubscriptionRequest,
    RuntimeTaskIMNotificationSubscriptionResponse,
    RuntimeTaskMaterializeRequest,
    RuntimeTaskQueueReorderRequest,
    RuntimeTaskQueueReorderResponse,
    RuntimeTaskRenameRequest,
    RuntimeTranscriptRequest,
    RuntimeTranscriptResponse,
    RuntimeTranscriptSearchRequest,
    RuntimeWorkListResponse,
    RuntimeWorkSearchItem,
    RuntimeWorkSearchProjectRef,
    RuntimeWorkSearchRequest,
    RuntimeWorkSearchResponse,
    RuntimeWorkspaceOpenRequest,
    RuntimeWorkspaceOpenResponse,
    RuntimeWorkspaceRemoveRequest,
    RuntimeWorkspaceRenameRequest,
    RuntimeWorkspaceSearchRequest,
    RuntimeWorkspaceSearchResponse,
)
from app.schemas.turn_file_changes import TurnFileChangesSummary
from app.services.device.command_service import execute_configured_device_command
from app.services.device.remote_control_policy import personal_task_devices
from app.services.device.runtime_route import resolve_runtime_route_identity
from app.services.device.runtime_rpc_service import (
    DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS,
    RuntimeRpcError,
    runtime_rpc_service,
)
from app.services.device_service import device_service
from app.services.im.session_service import (
    im_session_service,
)
from app.services.loop_items.service import loop_item_service
from app.services.object_storage import object_storage_presign_service
from app.services.runtime_continuation import (
    authorize_execution_origin,
    resolve_continuation_address,
)
from app.services.runtime_transcript_reader import (
    RuntimeTranscriptTransferError,
    read_complete_transcript,
)
from app.services.runtime_work_kind_store import (
    deactivate_device_workspace_kind,
    get_device_workspace_kind_by_id,
    list_device_workspace_kinds,
    touch_device_workspace_kind,
    upsert_device_workspace_kind,
)
from app.stores.tasks.transient import (
    build_transient_assistant_subtask,
    build_transient_task,
)
from shared.models.execution import ExecutionRequest
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)

RUNTIME_LIST_TIMEOUT_SECONDS = 30
RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS = 30
RUNTIME_SEARCH_TIMEOUT_SECONDS = 30
RUNTIME_SEND_TIMEOUT_SECONDS = 600
RUNTIME_CONTROL_TIMEOUT_SECONDS = 30
RUNTIME_CREATE_TIMEOUT_SECONDS = 600
RUNTIME_WORKSPACE_OPEN_TIMEOUT_SECONDS = 60
RUNTIME_FORK_TIMEOUT_SECONDS = 600
DEVICE_WORKSPACE_PREPARE_TIMEOUT_SECONDS = 600
RUNTIME_MODEL_TYPE = "runtime"
CLOUD_MODEL_TYPES = {"public", "user", "group"}
CLOUD_MODEL_NAMESPACE_OPTION = "weworkCloudModelNamespace"
CLOUD_MODEL_RESOURCE_USER_ID_OPTION = "weworkCloudModelResourceUserId"
CLOUD_MODEL_CONTEXT_WINDOW_OPTION = "weworkCloudModelContextWindow"
CLOUD_MODEL_MAX_OUTPUT_TOKENS_OPTION = "weworkCloudModelMaxOutputTokens"
CLOUD_MODEL_CODEX_CATALOG_MODEL_ID_OPTION = "weworkCloudModelCodexCatalogModelId"
CLOUD_MODEL_NATIVE_TOOL_SEARCH_OPTION = "weworkCloudModelNativeToolSearch"
CLOUD_MODEL_NATIVE_NAMESPACE_TOOLS_OPTION = "weworkCloudModelNativeNamespaceTools"
RUNTIME_PERMISSION_MODE_OPTIONS = {
    "read-only": ":read-only",
    "workspace-write": ":workspace",
    "full-access": ":danger-full-access",
}
WORKTREE_ROOT_DIR = "worktrees"
CHAT_WORKSPACE_DIR = "chats"
EXECUTOR_WORKSPACE_DIR = "workspace"
EXECUTOR_ROOT_DIR_NAMES = {"wegent-executor", ".wegent-executor"}
RUNTIME_WORKTREE_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]+$")


@dataclass(frozen=True)
class RuntimeTaskTarget:
    """Resolved device and workspace path for a runtime-local task."""

    device_id: str
    workspace_path: str
    project: Optional[Project] = None
    workspace_source: str = "local_path"


@dataclass(frozen=True)
class CompiledRuntimeTaskCreate:
    """Resolved Executor target and wire payload for one create request."""

    target: RuntimeTaskTarget
    payload: dict[str, Any]
    team_id: Optional[int] = None


@dataclass(frozen=True)
class RuntimeWorktreePath:
    """Parsed runtime worktree path metadata."""

    worktree_id: str
    project_dir_name: str


@dataclass(frozen=True)
class RuntimeForkWorkspaceTransfer:
    """Target workspace details for an optimized runtime fork transfer."""

    mode: str
    target_workspace_path: str
    source_commit: str


@dataclass(frozen=True)
class RuntimeWorkspaceListing:
    """Executor workspace listing plus local task summaries."""

    reporting_device_id: str
    local_tasks: list[LocalTaskSummary]
    order_index: int = 0
    label: Optional[str] = None
    workspace_source: Optional[str] = None
    remote_host_id: Optional[str] = None
    workspace_kind: Optional[str] = None


# A named project owns its tasks even if another project uses the same directory.
RuntimeWorkspaceListingKey = tuple[str, str, Optional[str]]


async def call_runtime_worktree_rpc(
    *,
    user_id: int,
    device_id: str,
    method: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Relay one Worktree operation to the user's addressed Runtime."""

    try:
        return await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method=method,
            payload=payload,
            timeout_seconds=(
                DEVICE_WORKSPACE_PREPARE_TIMEOUT_SECONDS
                if method == "runtime.worktrees.prepare"
                else DEFAULT_RUNTIME_RPC_TIMEOUT_SECONDS
            ),
        )
    except RuntimeRpcError as exc:
        status_code = (
            status.HTTP_404_NOT_FOUND
            if exc.code == "device_not_found"
            else status.HTTP_503_SERVICE_UNAVAILABLE
        )
        raise HTTPException(
            status_code=status_code,
            detail={
                "message": str(exc),
                "code": exc.code,
                "retryable": exc.retryable,
                "details": exc.details,
            },
        ) from exc


def normalize_workspace_path(path: str) -> str:
    """Normalize device paths for stable central mapping keys."""

    normalized = path.strip()
    if not normalized:
        raise ValueError("workspacePath is required")
    if normalized == "/":
        return "/"
    return normalized.rstrip("/") or "/"


def workspace_path_hash(path: str) -> str:
    """Return a stable uniqueness key for a normalized device path."""

    return sha256(normalize_workspace_path(path).encode("utf-8")).hexdigest()


def upsert_device_workspace(
    *,
    db: Session,
    user_id: int,
    payload: DeviceWorkspaceUpsert,
) -> DeviceWorkspaceResponse:
    """Create or update the central mapping for `user + device + workspace_path`."""

    project = _get_active_project(db, user_id, payload.project_id, None)
    workspace_path = normalize_workspace_path(payload.workspace_path)
    return upsert_device_workspace_kind(
        db=db,
        user_id=user_id,
        project_id=project.id,
        payload=payload,
        workspace_path=workspace_path,
        workspace_path_hash=workspace_path_hash(workspace_path),
    )


async def prepare_device_workspace(
    *,
    db: Session,
    user_id: int,
    payload: DeviceWorkspacePrepareRequest,
) -> DeviceWorkspacePrepareResponse:
    """Prepare a project child folder on one device and persist its mapping."""

    project = _get_active_project(db, user_id, payload.project_id, None)
    workspace_path = normalize_workspace_path(payload.workspace_path)
    config = ProjectConfig.model_validate(project.config or {})
    repo_url = config.git.url if config.is_workspace and config.git else None
    prepared_action = (
        await _prepare_git_workspace_path(
            db=db,
            user_id=user_id,
            device_id=payload.device_id,
            workspace_path=workspace_path,
            git_url=repo_url,
            branch=config.git.branch if config.git else None,
            git_domain=config.git.domain if config.git else None,
            action=payload.action,
        )
        if repo_url
        else await _prepare_plain_workspace_path(
            db=db,
            user_id=user_id,
            device_id=payload.device_id,
            workspace_path=workspace_path,
            action=payload.action,
        )
    )
    await _register_prepared_runtime_workspace(
        user_id=user_id,
        device_id=payload.device_id,
        workspace_path=workspace_path,
        project_name=project.name,
    )
    mapping = upsert_device_workspace(
        db=db,
        user_id=user_id,
        payload=DeviceWorkspaceUpsert(
            projectId=project.id,
            deviceId=payload.device_id,
            workspacePath=workspace_path,
            repoUrl=repo_url,
            label=payload.label,
        ),
    )
    return DeviceWorkspacePrepareResponse(
        mapping=mapping,
        preparedAction=prepared_action,
    )


def list_device_workspaces(
    *,
    db: Session,
    user_id: int,
    project_id: Optional[int] = None,
) -> list[DeviceWorkspaceResponse]:
    """List central device workspace mappings for a user."""

    project_ids = [project_id] if project_id is not None else None
    return list_device_workspace_kinds(
        db=db,
        user_id=user_id,
        project_ids=project_ids,
    )


def delete_device_workspace(
    *,
    db: Session,
    user_id: int,
    project_id: int,
    device_id: str,
    workspace_path: str,
) -> bool:
    """Deactivate one Project-to-device workspace mapping."""

    project = _get_active_project(db, user_id, project_id, None)
    normalized_path = normalize_workspace_path(workspace_path)
    return deactivate_device_workspace_kind(
        db=db,
        user_id=user_id,
        project_id=project.id,
        device_id=device_id.strip(),
        workspace_path_hash=workspace_path_hash(normalized_path),
    )


@trace_async("runtime_work.list", tracer_name="backend")
async def list_runtime_work(
    *,
    db: Session,
    user_id: int,
    device_id: str | None = None,
    pending_only: bool = False,
) -> RuntimeWorkListResponse:
    """Return runtime-native work grouped by executor workspace."""

    devices = personal_task_devices(await device_service.get_all_devices(db, user_id))
    if device_id is not None:
        devices = [device for device in devices if device.get("device_id") == device_id]
    devices_by_id = {str(device.get("device_id")): device for device in devices}
    runtime_workspaces = await _list_online_runtime_workspaces(
        user_id=user_id,
        devices=devices,
        pending_only=pending_only,
    )
    device_order = _runtime_device_order(devices)

    projects: list[RuntimeProjectWork] = []
    conversations: list[RuntimeDeviceWorkspace] = []
    total_tasks = 0

    for (device_id, workspace_path, owner_project_key), workspace_listing in sorted(
        runtime_workspaces.items(),
        key=lambda item: _runtime_workspace_order_key(item, device_order),
    ):
        tasks = workspace_listing.local_tasks
        total_tasks += len(tasks)
        device = devices_by_id.get(device_id)
        workspace_kind_fields = _runtime_workspace_kind_fields_from_tasks(
            workspace_path,
            tasks,
            workspace_listing.workspace_kind,
        )
        workspace = RuntimeDeviceWorkspace(
            id=None,
            projectId=None,
            deviceId=device_id,
            deviceName=_device_name(device, device_id),
            deviceStatus=_device_status(device),
            workspacePath=workspace_path,
            **workspace_kind_fields,
            label=workspace_listing.label,
            workspaceSource=workspace_listing.workspace_source,
            remoteHostId=workspace_listing.remote_host_id,
            mapped=True,
            available=_device_status(device) in {"online", "busy"},
            tasks=tasks,
        )
        if workspace.workspace_kind == "chat":
            conversations.append(workspace)
            continue
        project_ref = _runtime_project_ref_from_workspace(
            device_id,
            workspace_path,
            label=workspace_listing.label,
            owner_project_key=owner_project_key,
        )
        projects.append(
            RuntimeProjectWork(
                project=project_ref,
                deviceWorkspaces=[workspace],
            )
        )

    return RuntimeWorkListResponse(
        projects=projects,
        chats=conversations,
        totalTasks=total_tasks,
    )


@trace_async(span_name="runtime_work.transcript", tracer_name="backend.runtime_work")
async def get_runtime_transcript(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTranscriptRequest | RuntimeTaskAddress,
    allow_app_device_task_reading: bool = False,
    identity_only: bool = False,
) -> RuntimeTranscriptResponse | RuntimeTranscriptChunkResponse:
    """Read a session transcript, assembling device chunks for legacy HTTP callers."""

    if not isinstance(address, RuntimeTranscriptRequest):
        address = RuntimeTranscriptRequest.model_validate(address.model_dump())

    async def read(
        request: RuntimeTranscriptRequest,
    ) -> RuntimeTranscriptResponse | RuntimeTranscriptChunkResponse:
        """Reauthorize the original caller before requesting each device packet."""
        # A reused REPEATABLE READ transaction cannot observe committed revocation.
        # Close each independent authorization transaction before awaiting the device.
        with get_db_session() as read_db:
            packet_user_id, normalized_address = _resolve_runtime_session_read(
                read_db, user_id, request
            )
        return await _get_runtime_transcript_packet(
            user_id=packet_user_id,
            address=request,
            normalized_address=normalized_address,
            allow_app_device_task_reading=allow_app_device_task_reading,
            identity_only=identity_only,
        )

    if address.transcript_protocol_version == 2:
        return await read(address)
    try:
        return await asyncio.wait_for(
            read_complete_transcript(address, read),
            timeout=RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
        )
    except (RuntimeTranscriptTransferError, ValidationError) as exc:
        reason = (
            str(exc)
            if isinstance(exc, RuntimeTranscriptTransferError)
            else "invalid_transcript_response"
        )
        logger.warning(
            "[RuntimeWork] Transcript transfer rejected: user_id=%s device_id=%s "
            "task_id=%s code=%s",
            user_id,
            address.device_id,
            address.local_task_id,
            reason,
        )
        raise HTTPException(
            502, "Runtime returned an invalid conversation response"
        ) from exc
    except asyncio.TimeoutError as exc:
        logger.warning(
            "[RuntimeWork] Transcript transfer timed out: user_id=%s device_id=%s "
            "task_id=%s timeout_seconds=%s",
            user_id,
            address.device_id,
            address.local_task_id,
            RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
        )
        raise HTTPException(502, "Runtime transcript transfer timed out") from exc


async def _get_runtime_transcript_packet(
    *,
    user_id: int,
    address: RuntimeTranscriptRequest,
    normalized_address: RuntimeTaskAddress,
    allow_app_device_task_reading: bool = False,
    identity_only: bool = False,
) -> RuntimeTranscriptResponse | RuntimeTranscriptChunkResponse:
    """Read one authorized packet without holding its permission transaction open."""
    payload = _runtime_transcript_payload(address, normalized_address)
    if identity_only:
        payload["identityOnly"] = True
    started_at = time.perf_counter()
    logger.info(
        "[RuntimeWork] Requesting runtime transcript: user_id=%s device_id=%s local_task_id=%s workspace_path=%s limit=%s before_cursor=%s include_full_content=%s",
        user_id,
        normalized_address.device_id,
        normalized_address.local_task_id,
        normalized_address.workspace_path,
        payload.get("limit"),
        payload.get("beforeCursor"),
        payload.get("includeFullContent"),
    )
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=normalized_address.device_id,
            method="runtime.tasks.transcript",
            payload=payload,
            timeout_seconds=RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
            **(
                {"allow_app_device_task_reading": True}
                if allow_app_device_task_reading
                or getattr(address, "project_session", None) is not None
                else {}
            ),
        )
    except RuntimeRpcError as exc:
        elapsed_ms = int((time.perf_counter() - started_at) * 1000)
        logger.warning(
            "[RuntimeWork] Runtime transcript RPC failed: user_id=%s device_id=%s local_task_id=%s elapsed_ms=%s detail=%s",
            user_id,
            normalized_address.device_id,
            normalized_address.local_task_id,
            elapsed_ms,
            str(exc),
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    if result.get("success") is False:
        code = result.get("code")
        if not isinstance(code, str) or code not in {
            "runtime_rpc_response_too_large",
            "runtime_rpc_response_encoding_failed",
            "unsupported_transcript_protocol",
            "transcript_snapshot_expired",
        }:
            code = "runtime_rpc_failed"
        logger.warning(
            "[RuntimeWork] Runtime transcript device rejected request: user_id=%s "
            "device_id=%s task_id=%s code=%s",
            user_id,
            normalized_address.device_id,
            normalized_address.local_task_id,
            code,
        )
    _raise_runtime_rpc_failure(result)
    elapsed_ms = int((time.perf_counter() - started_at) * 1000)
    logger.info(
        "[RuntimeWork] Runtime transcript RPC completed: user_id=%s device_id=%s local_task_id=%s elapsed_ms=%s message_count=%s messages_with_subtask=%s messages_with_file_changes=%s has_more_before=%s before_cursor=%s",
        user_id,
        normalized_address.device_id,
        normalized_address.local_task_id,
        elapsed_ms,
        (
            len(result.get("messages", []))
            if isinstance(result.get("messages"), list)
            else None
        ),
        _runtime_message_count(result, "subtaskId"),
        _runtime_message_count(result, "fileChanges"),
        result.get("hasMoreBefore"),
        result.get("beforeCursor"),
    )
    try:
        if "transcriptProtocolVersion" in result:
            packet = RuntimeTranscriptChunkResponse.model_validate(result)
            logger.info(
                "[RuntimeWork] Transcript chunk received: user_id=%s device_id=%s "
                "task_id=%s offset=%s total_bytes=%s base64_bytes=%s",
                user_id,
                normalized_address.device_id,
                normalized_address.local_task_id,
                packet.transfer.offset,
                packet.transfer.total_bytes,
                len(packet.transfer.payload),
            )
            return packet
        if not isinstance(result.get("turns"), list):
            raise HTTPException(
                502, "Runtime transcript response is missing canonical turns"
            )
        return RuntimeTranscriptResponse.model_validate(result)
    except ValidationError as exc:
        logger.error(
            "[RuntimeWork] Invalid transcript response: device_id=%s task_id=%s fields=%s",
            normalized_address.device_id,
            normalized_address.local_task_id,
            [error["loc"] for error in exc.errors()],
        )
        raise HTTPException(
            502, "Runtime returned an invalid conversation response"
        ) from exc


async def search_runtime_work(
    *,
    db: Session,
    user_id: int,
    request: RuntimeWorkSearchRequest,
) -> RuntimeWorkSearchResponse:
    """Search runtime transcripts on online or busy devices owned by the user."""

    devices = personal_task_devices(await device_service.get_all_devices(db, user_id))
    searchable_devices: list[tuple[str, dict[str, Any]]] = []
    for device in devices:
        device_id = str(device.get("device_id") or "")
        if not device_id or _device_status(device) not in {"online", "busy"}:
            continue
        searchable_devices.append((device_id, device))

    device_results = await asyncio.gather(
        *(
            _search_runtime_work_device(
                user_id=user_id,
                device_id=device_id,
                device=device,
                request=request,
            )
            for device_id, device in searchable_devices
        )
    )
    items = [item for device_items in device_results for item in device_items]

    items.sort(
        key=lambda item: _parse_optional_timestamp(item.updated_at),
        reverse=True,
    )
    return RuntimeWorkSearchResponse(items=items[: request.limit])


async def _search_runtime_work_device(
    *,
    user_id: int,
    device_id: str,
    device: dict[str, Any],
    request: RuntimeWorkSearchRequest,
) -> list[RuntimeWorkSearchItem]:
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.tasks.search",
            payload={
                "query": request.query,
                "limit": request.limit,
                "includeArchived": request.include_archived,
            },
            timeout_seconds=RUNTIME_SEARCH_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError:
        return []
    if result.get("success") is False:
        return []
    return _runtime_search_items_from_result(
        result=result,
        device=device,
        device_id=device_id,
        project_id=request.project_id,
    )


async def revert_runtime_file_changes(
    *,
    db: Session,
    user_id: int,
    request: RuntimeFileChangesRevertRequest,
) -> RuntimeFileChangesRevertResponse:
    """Revert a native runtime file-change artifact on the owning device."""

    address = _normalized_address(request.address)
    _ensure_owned_device(db, user_id, address.device_id)
    summary = TurnFileChangesSummary.model_validate(
        _runtime_file_changes_summary_payload(request.file_changes)
    )
    if summary.device_id != address.device_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Runtime file changes device does not match the task address",
        )
    if summary.status == "reverted":
        return RuntimeFileChangesRevertResponse(
            fileChanges=summary.model_dump(mode="json")
        )

    result = await execute_configured_device_command(
        db=db,
        user_id=user_id,
        device_id=address.device_id,
        command_key="turn_file_changes_revert",
        path=summary.workspace_path,
        args=[summary.artifact_id],
        timeout_seconds=30,
        max_output_bytes=5 * 1024 * 1024,
    )
    payload = result.get("stdout") if isinstance(result, dict) else None
    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Device returned malformed artifact output",
        )
    if payload.get("status") == "conflicted":
        updated = _runtime_file_changes_with_status(summary, "conflicted")
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"file_changes": updated, "message": "Patch does not apply"},
        )
    if payload.get("status") == "artifact_missing":
        updated = _runtime_file_changes_with_status(summary, "artifact_missing")
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail={"file_changes": updated, "message": "Artifact is missing"},
        )
    if payload.get("success") is not True:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(payload.get("error") or "Runtime file changes revert failed"),
        )
    if payload.get("status") != "reverted":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Device returned an invalid revert result",
        )

    return RuntimeFileChangesRevertResponse(
        fileChanges=_runtime_file_changes_with_status(summary, "reverted")
    )


@trace_async(span_name="runtime_work.send", tracer_name="backend.runtime_work")
async def send_runtime_message(
    *,
    db: Session,
    user_id: int,
    request: RuntimeSendRequest,
    allow_app_device_task_messaging: bool = False,
    via_control_task: bool = False,
) -> RuntimeSendResponse:
    """Continue a LocalTask through the owning local executor."""

    address = _normalized_address(request.address)
    _ensure_owned_device(db, user_id, address.device_id)
    if request.im_question_answer is not None:
        from app.services.im.question_context import submit_interpreted_answer

        return await submit_interpreted_answer(db, user_id, request)

    _touch_workspace_mapping(db, user_id, address)
    payload = {
        **_runtime_task_address_payload(address),
        "message": request.message,
    }
    if request.queue_if_busy:
        payload["queueIfBusy"] = True
    if request.resource_event_keys is not None:
        payload["resourceEventKeys"] = request.resource_event_keys
    _apply_runtime_user_message_identity(payload, request)
    if request.guidance_correction is not None:
        payload["guidanceCorrection"] = request.guidance_correction.model_dump(
            by_alias=True
        )
    attachments = _runtime_attachment_payloads(db, user_id, request.attachment_ids)
    if attachments:
        payload["attachments"] = attachments
    if request.source:
        payload["source"] = request.source.model_dump()
    if request.request_user_input_response is not None:
        payload["requestUserInputResponse"] = request.request_user_input_response
    if request.additional_context is not None:
        payload["additionalContext"] = request.additional_context
    return await _dispatch_runtime_send(
        db=db,
        user_id=user_id,
        address=address,
        payload=payload,
        request=request,
        rpc_method="runtime.tasks.send",
        allow_app_device_task_messaging=allow_app_device_task_messaging,
        via_control_task=via_control_task,
    )


async def interrupt_and_send_runtime_message(
    *,
    db: Session,
    user_id: int,
    request: RuntimeSendRequest,
) -> RuntimeSendResponse:
    """Interrupt the active turn and immediately continue the same LocalTask."""

    address = _normalized_address(request.address)
    _ensure_owned_device(db, user_id, address.device_id)
    _touch_workspace_mapping(db, user_id, address)
    payload = {
        **_runtime_task_address_payload(address),
        "message": request.message,
    }
    _apply_runtime_user_message_identity(payload, request)
    attachments = _runtime_attachment_payloads(db, user_id, request.attachment_ids)
    if attachments:
        payload["attachments"] = attachments
    if request.source:
        payload["source"] = request.source.model_dump()
    if request.additional_context is not None:
        payload["additionalContext"] = request.additional_context
    return await _dispatch_runtime_send(
        db=db,
        user_id=user_id,
        address=address,
        payload=payload,
        request=request,
        rpc_method="runtime.tasks.interrupt_and_send",
    )


def _apply_runtime_user_message_identity(
    payload: dict[str, Any],
    request: RuntimeSendRequest,
) -> None:
    """Forward the stable identity used to correlate a runtime user turn."""

    client_user_message_id = str(request.client_user_message_id or "").strip()
    if not client_user_message_id:
        return
    payload["clientUserMessageId"] = client_user_message_id
    payload["createdAt"] = int(time.time() * 1000)


async def _dispatch_runtime_send(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
    payload: dict[str, Any],
    request: RuntimeSendRequest,
    rpc_method: str,
    allow_app_device_task_messaging: bool = False,
    via_control_task: bool = False,
) -> RuntimeSendResponse:
    """Send a runtime task message with the required execution request.

    The executor requires ``executionRequest`` to spawn a new turn (it carries
    model config, user info, skills, etc.). Backend clients use the same compiler
    as Wework's Team materialization, preserving the original task binding and
    selected model. Unbound tasks use the direct Wework execution builder.
    Blocking question responses use a dedicated executor channel. Async answers
    reauthorize the native origin and let the Executor continue with its saved
    execution profile. Both omit ``executionRequest`` from the backend RPC.
    """
    if request.conversation_context is not None:
        payload["conversationContext"] = request.conversation_context
    if (request.request_user_input_response or {}).get("delivery") == "async":
        # Async answers may start a new execution. Reauthorize its native origin
        # just like ordinary continuation, while the Executor restores its model.
        address = await resolve_continuation_address(
            db=db,
            user_id=user_id,
            address=address,
            allow_app_device_task_messaging=allow_app_device_task_messaging,
        )
        handle = address.runtime_handle or {}
        authorize_execution_origin(
            db, user_id, handle.get("origin"), handle.get("cloudProjectId")
        )
        payload.update(_runtime_task_address_payload(address))
    if request.request_user_input_response is None:
        address = await resolve_continuation_address(
            db=db,
            user_id=user_id,
            address=address,
            allow_app_device_task_messaging=allow_app_device_task_messaging,
        )
        payload.update(_runtime_task_address_payload(address))
        try:
            execution_request = _build_runtime_send_execution_request(
                db=db,
                user_id=user_id,
                address=address,
                message=request.message,
                attachment_ids=request.attachment_ids,
                model_selection=request.model_selection,
                additional_context=request.additional_context,
            )
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception(
                "[RuntimeWork] Failed to build executionRequest for runtime send"
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to build runtime execution request",
            ) from exc
        payload["executionRequest"] = execution_request.to_dict()
    if request.model_selection:
        payload["modelSelection"] = request.model_selection.model_dump(
            by_alias=True,
        )
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=address.device_id,
            method=rpc_method,
            payload=payload,
            timeout_seconds=RUNTIME_SEND_TIMEOUT_SECONDS,
            allow_app_device_task_messaging=allow_app_device_task_messaging,
            via_control_task=via_control_task,
            **(
                {"compiled_continuation": True}
                if request.request_user_input_response is None
                else {}
            ),
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_send_response(result, address.local_task_id)


async def send_runtime_guidance(
    *,
    db: Session,
    user_id: int,
    request: RuntimeGuidanceRequest,
) -> RuntimeGuidanceResponse:
    """Steer an active LocalTask turn through the owning local executor."""

    address = _normalized_address(request.address)
    _ensure_owned_device(db, user_id, address.device_id)
    _touch_workspace_mapping(db, user_id, address)
    payload = {
        **_runtime_task_address_payload(address),
        "message": request.message,
    }
    attachments = _runtime_attachment_payloads(db, user_id, request.attachment_ids)
    if set(request.attachment_ids) - {attachment["id"] for attachment in attachments}:
        return RuntimeGuidanceResponse(
            success=False,
            accepted=False,
            taskId=address.local_task_id,
            code="guidance_attachment_unavailable",
            error="One or more attachments are unavailable",
        )
    if attachments:
        from app.services.auth import create_task_token

        user = _get_user(db, user_id)
        payload["attachments"] = attachments
        payload["attachmentDownload"] = {
            "backendUrl": settings.BACKEND_INTERNAL_URL,
            "authToken": create_task_token(
                task_id=0,
                subtask_id=0,
                user_id=user.id,
                user_name=user.user_name,
                expires_delta_minutes=15,
            ),
        }
    if request.client_guidance_id:
        payload["clientGuidanceId"] = request.client_guidance_id
    if request.conversation_context is not None:
        payload["conversationContext"] = request.conversation_context
    if request.additional_context:
        payload["additionalContext"] = request.additional_context
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=address.device_id,
            method="runtime.tasks.guidance",
            payload=payload,
            timeout_seconds=RUNTIME_SEND_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_guidance_response(result, address.local_task_id)


async def get_im_notification_settings(
    *,
    db: Session,
    user_id: int,
) -> RuntimeIMNotificationSettingsResponse:
    """Return global and task-level IM notification settings for runtime tasks."""

    global_settings = await im_session_service.get_global_notification_settings(user_id)
    global_session = (
        await _load_user_im_session(user_id, global_settings.session_key)
        if global_settings.session_key
        else None
    )
    subscriptions = (
        await im_session_service.list_runtime_task_notification_subscriptions(
            user_id=user_id,
        )
    )
    return RuntimeIMNotificationSettingsResponse(
        global_settings={
            "enabled": global_settings.enabled,
            "sessionKey": global_settings.session_key,
            "session": (
                _im_notification_session_out(global_session) if global_session else None
            ),
        },
        runtimeTaskSubscriptions=[
            RuntimeTaskIMNotificationSubscription(
                address=_runtime_task_address_from_notification_key(task_key),
                sessionKeys=session_keys,
                sessions=[
                    _im_notification_session_out(session)
                    for session in await _load_user_im_sessions(user_id, session_keys)
                ],
            )
            for task_key, session_keys in subscriptions.items()
        ],
    )


async def update_global_im_notification(
    *,
    db: Session,
    user_id: int,
    request: RuntimeGlobalIMNotificationUpdateRequest,
) -> RuntimeIMNotificationSettingsResponse:
    """Update the user-level IM notification quick switch."""

    await im_session_service.update_global_notification(
        db,
        user_id=user_id,
        enabled=request.enabled,
        session_key=request.session_key,
    )
    return await get_im_notification_settings(db=db, user_id=user_id)


async def subscribe_runtime_task_im_notification(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskIMNotificationSubscriptionRequest,
) -> RuntimeTaskIMNotificationSubscriptionResponse:
    """Subscribe a device-local runtime task to private IM notifications."""

    address = _normalized_address(request.address)
    _ensure_owned_device(db, user_id, address.device_id)
    sessions = await im_session_service.load_user_sessions_by_keys(
        db,
        user_id=user_id,
        session_keys=request.session_keys,
    )
    runtime_task = _runtime_task_address_payload(address)
    for session in sessions:
        await im_session_service.subscribe_runtime_task_notification(
            db,
            session=session,
            runtime_task=runtime_task,
        )
    return RuntimeTaskIMNotificationSubscriptionResponse(
        address=address,
        subscribed=True,
        sessionKeys=[session.session_key for session in sessions],
    )


async def unsubscribe_runtime_task_im_notification(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
) -> RuntimeTaskIMNotificationSubscriptionResponse:
    """Remove all private IM notification subscriptions for one runtime task."""

    normalized_address = _normalized_address(address)
    _ensure_owned_device(db, user_id, normalized_address.device_id)
    await im_session_service.unsubscribe_runtime_task_notification(
        user_id=user_id,
        runtime_task=_runtime_task_address_payload(normalized_address),
    )
    return RuntimeTaskIMNotificationSubscriptionResponse(
        address=normalized_address,
        subscribed=False,
        sessionKeys=[],
    )


async def archive_runtime_task(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
) -> RuntimeTaskArchiveResponse:
    """Archive a LocalTask through the owning local executor."""

    normalized_address = _normalized_address(address)
    _ensure_owned_device(db, user_id, normalized_address.device_id)
    _touch_workspace_mapping(db, user_id, normalized_address)
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=normalized_address.device_id,
            method="runtime.tasks.archive",
            payload={
                **_runtime_task_address_payload(normalized_address),
                **(
                    {"cleanupWorktree": True}
                    if isinstance(address, RuntimeTaskArchiveRequest)
                    and address.cleanup_worktree
                    else {}
                ),
            },
            timeout_seconds=RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_archive_response(result, normalized_address)


async def rename_runtime_task(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskRenameRequest,
) -> RuntimeTaskArchiveResponse:
    """Rename a LocalTask through the owning local executor."""

    normalized_address = _normalized_address(request.address)
    title = request.title.strip()
    if not title:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="title is required",
        )
    _ensure_owned_device(db, user_id, normalized_address.device_id)
    _touch_workspace_mapping(db, user_id, normalized_address)
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=normalized_address.device_id,
            method="runtime.tasks.rename",
            payload={
                **_runtime_task_address_payload(normalized_address),
                "title": title,
            },
            timeout_seconds=RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_archive_response(result, normalized_address)


async def cancel_runtime_task(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
    runtime_turn_id: Optional[str] = None,
) -> RuntimeTaskCancelResponse:
    """Cancel a running LocalTask through the owning local executor."""

    normalized_address, result = await _call_runtime_task_control(
        db=db,
        user_id=user_id,
        address=address,
        method="runtime.tasks.cancel",
        payload_patch=(
            {
                "subtask_id": (
                    int(runtime_turn_id)
                    if runtime_turn_id.isdigit()
                    else runtime_turn_id
                )
            }
            if runtime_turn_id is not None
            else None
        ),
    )
    return _runtime_cancel_response(result, normalized_address)


async def force_start_runtime_task(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
) -> RuntimeTaskCancelResponse:
    """Force one queued LocalTask to run through the owning executor."""

    normalized_address, result = await _call_runtime_task_control(
        db=db,
        user_id=user_id,
        address=address,
        method="runtime.tasks.force_start",
    )
    return _runtime_cancel_response(result, normalized_address)


async def reorder_runtime_task_queue(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskQueueReorderRequest,
) -> RuntimeTaskQueueReorderResponse:
    """Move one queued LocalTask to a new persisted execution position."""

    normalized_address, result = await _call_runtime_task_control(
        db=db,
        user_id=user_id,
        address=request,
        method="runtime.tasks.queue.reorder",
        payload_patch={"queuePosition": request.queue_position},
    )
    response = _runtime_cancel_response(result, normalized_address)
    return RuntimeTaskQueueReorderResponse(
        **response.model_dump(by_alias=True),
        orderedTaskIds=[
            str(task_id) for task_id in (result.get("orderedTaskIds") or [])
        ],
    )


async def _call_runtime_task_control(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
    method: str,
    payload_patch: Optional[dict[str, Any]] = None,
) -> tuple[RuntimeTaskAddress, dict[str, Any]]:
    normalized_address = _normalized_address(address)
    _ensure_owned_device(db, user_id, normalized_address.device_id)
    _touch_workspace_mapping(db, user_id, normalized_address)
    payload = _runtime_task_address_payload(normalized_address)
    payload.update(payload_patch or {})
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=normalized_address.device_id,
            method=method,
            payload=payload,
            timeout_seconds=RUNTIME_CONTROL_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return normalized_address, result


async def list_archived_conversations(
    *,
    db: Session,
    user_id: int,
    request: ArchivedConversationsListRequest,
) -> ArchivedConversationsListResponse:
    """List archived conversations from online device-local runtime state."""

    devices = await device_service.get_all_devices(db, user_id)
    if request.device_id:
        _ensure_owned_device(db, user_id, request.device_id)
        devices = [
            device
            for device in devices
            if str(device.get("device_id") or "") == request.device_id
        ]

    project_lookup = _archived_project_lookup(db, user_id)
    items: list[ArchivedConversationItem] = []
    for device in devices:
        device_id = str(device.get("device_id") or "")
        if not device_id or _device_status(device) not in {"online", "busy"}:
            continue
        device_source = _archived_device_source(device)
        if request.source != "all" and request.source != device_source:
            continue
        try:
            result = await runtime_rpc_service.call(
                user_id=user_id,
                device_id=device_id,
                method="runtime.archived_conversations.list",
                payload=_archived_list_payload(request),
                timeout_seconds=RUNTIME_LIST_TIMEOUT_SECONDS,
            )
        except RuntimeRpcError:
            continue
        for raw_item in result.get("items", []):
            item = _archived_conversation_item(
                raw_item,
                device_id=device_id,
                device_name=_device_name(device, device_id),
                device_address=_device_address(device, device_id),
                source=device_source,
                project_lookup=project_lookup,
            )
            if item is not None and _include_archived_item(item, request):
                items.append(item)

    items = _sort_archived_items(items, request.sort)
    return ArchivedConversationsListResponse(
        items=items,
        projectGroups=_archived_project_groups(items),
        total=len(items),
    )


async def archive_project_conversations(
    *,
    db: Session,
    user_id: int,
    request: RuntimeArchiveProjectConversationsRequest,
) -> RuntimeArchivedConversationBulkResponse:
    """Archive active conversations under one runtime project."""

    if request.project_id is None and not request.runtime_project_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="projectId or runtimeProjectKey is required",
        )
    if request.project_id is not None:
        _get_active_project(db, user_id, request.project_id, None)

    runtime_work = await list_runtime_work(db=db, user_id=user_id)
    addresses = _active_runtime_addresses(
        runtime_work,
        project_id=request.project_id,
        runtime_project_key=request.runtime_project_key,
    )
    return await _archive_runtime_addresses(
        db=db,
        user_id=user_id,
        addresses=addresses,
    )


async def archive_all_conversations(
    *,
    db: Session,
    user_id: int,
) -> RuntimeArchivedConversationBulkResponse:
    """Archive all active runtime conversations visible on online devices."""

    runtime_work = await list_runtime_work(db=db, user_id=user_id)
    addresses = _active_runtime_addresses(runtime_work)
    return await _archive_runtime_addresses(
        db=db,
        user_id=user_id,
        addresses=addresses,
    )


async def unarchive_conversation(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
) -> RuntimeTaskArchiveResponse:
    """Unarchive one device-local conversation through the owning executor."""

    normalized_address = _normalized_address(address)
    _ensure_owned_device(db, user_id, normalized_address.device_id)
    result = await _call_archived_conversation_rpc(
        user_id=user_id,
        address=normalized_address,
        method="runtime.archived_conversations.unarchive",
    )
    if result.get("success") and normalized_address.workspace_path:
        _touch_workspace_mapping(db, user_id, normalized_address)
    return _runtime_archive_response(result, normalized_address)


async def delete_archived_conversation(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
) -> RuntimeTaskArchiveResponse:
    """Delete one archived device-local conversation through the executor."""

    normalized_address = _normalized_address(address)
    _ensure_owned_device(db, user_id, normalized_address.device_id)
    result = await _call_archived_conversation_rpc(
        user_id=user_id,
        address=normalized_address,
        method="runtime.archived_conversations.delete",
    )
    return _runtime_archive_response(result, normalized_address)


async def delete_archived_conversations_bulk(
    *,
    db: Session,
    user_id: int,
    request: RuntimeArchivedConversationBulkRequest,
) -> RuntimeArchivedConversationBulkResponse:
    """Delete archived conversations grouped by owning device RPC."""

    addresses = [_normalized_address(address) for address in request.items]
    for address in addresses:
        _ensure_owned_device(db, user_id, address.device_id)

    grouped: dict[str, list[RuntimeTaskAddress]] = {}
    for address in addresses:
        grouped.setdefault(address.device_id, []).append(address)

    results: list[dict[str, Any]] = []
    deleted_count = 0
    for device_id, device_addresses in grouped.items():
        try:
            result = await runtime_rpc_service.call(
                user_id=user_id,
                device_id=device_id,
                method="runtime.archived_conversations.delete_bulk",
                payload={
                    "items": [
                        _runtime_task_address_payload(address)
                        for address in device_addresses
                    ]
                },
                timeout_seconds=RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
            )
        except RuntimeRpcError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=str(exc),
            ) from exc
        results.append(result)
        deleted_count += int(result.get("deletedCount") or 0)

    return RuntimeArchivedConversationBulkResponse(
        accepted=True,
        requestedCount=len(addresses),
        acceptedCount=len(addresses),
        deletedCount=deleted_count,
        results=results,
    )


async def create_runtime_task(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
) -> RuntimeTaskCreateResponse:
    """Create a LocalTask on the selected device executor without DB Task rows."""

    compiled = compile_runtime_task_create(
        db=db,
        user_id=user_id,
        request=request,
        allow_personal_runtime_control=True,
    )
    binding = None
    if request.project_space is not None:
        binding = _runtime_task_binding_request(request, compiled)
        _bind_runtime_task_project_space(
            db,
            user_id,
            request.project_space,
            binding,
        )
    try:
        response = await _dispatch_compiled_runtime_task(
            user_id=user_id,
            compiled=compiled,
            compile_on_device=request.compile_on_device,
        )
    except RuntimeRpcError as exc:
        if binding is not None and exc.code in RUNTIME_BINDING_REJECTED_CODES:
            loop_item_service.unbind_runtime_task(
                db,
                item_id=request.project_space.item_id,
                values=binding,
                user_id=user_id,
            )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    if binding is not None and not response.accepted:
        loop_item_service.unbind_runtime_task(
            db,
            item_id=request.project_space.item_id,
            values=binding,
            user_id=user_id,
        )
    return response


RUNTIME_BINDING_REJECTED_CODES = frozenset(
    {
        "device_not_found",
        "device_offline",
        "runtime_route_missing",
        "permission_denied",
        "invalid_params",
    }
)


def _runtime_task_binding_request(
    request: RuntimeTaskCreateRequest,
    compiled: CompiledRuntimeTaskCreate,
) -> LoopItemTaskBind:
    task_id = request.local_task_id or compiled.payload.get("taskId")
    if not task_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="taskId is required for project binding",
        )
    return LoopItemTaskBind(
        deviceId=compiled.target.device_id,
        taskId=task_id,
        taskTitle=request.title or compiled.payload.get("title"),
        wegentTeamId=request.wegent_team_id,
        modelSelection=request.model_selection,
        executionContext={
            "runtime": compiled.payload.get("runtime") or request.runtime,
            "providerInstanceId": compiled.payload.get("providerInstanceId"),
            "workspacePath": compiled.target.workspace_path,
        },
    )


def _bind_runtime_task_project_space(
    db: Session,
    user_id: int,
    space: RuntimeProjectSpaceBinding,
    values: LoopItemTaskBind,
) -> None:
    """Bind the runtime task before dispatch in the creation transaction."""

    if space.store != "backend":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Backend runtime creation requires a backend project space",
        )
    try:
        if space.item_id:
            item = loop_item_service.get(db, space.item_id, user_id)
            if str(item.cloud_project_id) != str(space.space_id):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Issue does not belong to the selected project space",
                )
            loop_item_service.bind_execution_task(
                db,
                item_id=space.item_id,
                values=values,
                user_id=user_id,
                commit=False,
            )
        else:
            try:
                project_id = int(space.space_id)
            except (TypeError, ValueError) as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Invalid project space",
                ) from exc
            loop_item_service.bind_project_task(
                db,
                project_id,
                values,
                user_id,
                commit=False,
            )
        db.commit()
    except Exception:
        db.rollback()
        raise


async def _dispatch_compiled_runtime_task(
    *,
    user_id: int,
    compiled: CompiledRuntimeTaskCreate,
    compile_on_device: bool = False,
) -> RuntimeTaskCreateResponse:
    """Dispatch one already compiled runtime task."""

    result = await runtime_rpc_service.call(
        user_id=user_id,
        device_id=compiled.target.device_id,
        method=(
            "runtime.tasks.create_from_intent"
            if compile_on_device
            else "runtime.tasks.create"
        ),
        payload=compiled.payload,
        timeout_seconds=RUNTIME_CREATE_TIMEOUT_SECONDS,
    )
    response = _runtime_create_response(
        result,
        compiled.payload["runtime"],
        compiled.target.device_id,
        compiled.target.workspace_path,
        compiled.target.workspace_source,
    )
    if compiled.team_id is not None:
        response.runtime_handle = {
            **(response.runtime_handle or {}),
            "wegentTeam": {"id": compiled.team_id},
        }
    return response


def compile_runtime_task_create(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    execution_user_id: int | None = None,
    project_device_id: int | None = None,
    project_model_config: dict[str, Any] | None = None,
    allow_personal_runtime_control: bool = False,
) -> CompiledRuntimeTaskCreate:
    """Compile a create request for a Backend-owned Executor target."""

    target = _resolve_runtime_task_target(db, user_id, request)
    if project_device_id is None:
        _ensure_owned_device(db, user_id, target.device_id)
    else:
        from app.services.device.identity import resolve_device_alias

        device = db.get(Kind, project_device_id)
        if (
            not device
            or device.user_id != user_id
            or device.kind != "Device"
            or not device.is_active
            or not resolve_device_alias([device], target.device_id)
        ):
            raise HTTPException(403, "Project runner identity mismatch")
    return _compile_runtime_task_create(
        db=db,
        user_id=execution_user_id if execution_user_id is not None else user_id,
        request=request,
        target=target,
        device_owner_id=user_id,
        project_model_config=project_model_config,
        allow_personal_runtime_control=allow_personal_runtime_control,
    )


def materialize_runtime_task_create(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
) -> CompiledRuntimeTaskCreate:
    """Compile the canonical Executor payload without choosing its transport."""

    target = _resolve_runtime_task_target(db, user_id, request)
    if request.wegent_team_id is None:
        _ensure_owned_device(db, user_id, target.device_id)
    return _compile_runtime_task_create(
        db=db,
        user_id=user_id,
        request=request,
        target=target,
    )


def _compile_runtime_task_create(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    target: RuntimeTaskTarget,
    device_owner_id: int | None = None,
    project_model_config: dict[str, Any] | None = None,
    allow_personal_runtime_control: bool = False,
) -> CompiledRuntimeTaskCreate:
    """Compile one already resolved runtime target."""

    if request.project_space is not None:
        space = request.project_space
        origin = dict(request.origin or {})
        for key in ("project_store", "cloud_project_id", "loopItemId", "loop_item_id"):
            origin.pop(key, None)
        origin.update(projectStore="backend", cloudProjectId=space.space_id)
        if space.item_id is not None:
            origin["loopItemId"] = space.item_id
        request = request.model_copy(
            update={"cloud_project_id": space.space_id, "origin": origin}
        )
    if request.initial_message_sequence:
        first = request.initial_message_sequence.steps[0]
        request = request.model_copy(
            update={
                "attachment_ids": list(
                    dict.fromkeys([*request.attachment_ids, *first.attachment_ids])
                ),
                "attachments": [*request.attachments, *first.attachments],
            }
        )

    with _shared_runtime_agent(db, user_id, request) as shared_agent:
        if shared_agent is not None and device_owner_id != user_id:
            _ensure_owned_device(db, user_id, target.device_id)
        identity_request = _runtime_identity_request(request)
        if project_model_config is not None:
            # Keep the gateway token out of the persisted intent and outer payload.
            identity_request = identity_request.model_copy(
                update={"runtime_model_config": project_model_config, "model_id": None}
            )
        execution_request = _build_runtime_execution_request(
            db=db,
            user_id=user_id,
            request=identity_request,
            target=target,
            shared_agent=shared_agent,
            allow_personal_runtime_control=allow_personal_runtime_control,
        )
    return CompiledRuntimeTaskCreate(
        target=target,
        payload=_runtime_task_create_payload(
            db=db,
            user_id=user_id,
            request=request,
            target=target,
            execution_request=execution_request,
            shared_agent=shared_agent is not None,
        ),
        team_id=request.wegent_team_id,
    )


def _runtime_identity_request(
    request: RuntimeTaskCreateRequest,
) -> RuntimeTaskCreateRequest:
    """Keep native model credentials and provider configuration on the target device."""
    if not request.compile_on_device or request.model_type != RUNTIME_MODEL_TYPE:
        return request
    return request.model_copy(
        update={
            "provider_instance_id": _runtime_provider_instance(request),
            "model_id": None,
            "model_type": None,
            "model_options": {},
            "model_selection": None,
        }
    )


def _runtime_task_create_payload(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    target: RuntimeTaskTarget,
    execution_request: Any,
    shared_agent: bool = False,
) -> dict[str, Any]:
    """Compile one validated create request into the Executor wire payload."""

    runtime = _runtime_execution_runtime(request, execution_request)
    payload: dict[str, Any] = {
        "runtime": runtime,
        "message": request.message,
        "title": _runtime_task_title(request),
        "executionRequest": _runtime_execution_request_payload(execution_request),
    }
    if target.workspace_path:
        payload["workspacePath"] = target.workspace_path
    if request.schema_version >= 2:
        payload["schemaVersion"] = 2
    optional_values = {
        "taskId": request.local_task_id,
        "providerInstanceId": _runtime_provider_instance(request),
        "runtimeExecutablePath": request.runtime_executable_path,
        "runtimePermissionMode": request.runtime_permission_mode,
        "clientUserMessageId": request.client_user_message_id,
        "standaloneChatWorkspace": request.standalone_chat_workspace,
        "runtimeProjectKey": request.runtime_project_key,
        "runtimeProjectName": request.runtime_project_name,
        "projectInstructions": request.project_instructions,
        "friendlyTitle": request.friendly_title,
        "modelId": request.model_id,
        "modelType": request.model_type,
        "modelConfig": request.runtime_model_config,
        "forceStart": request.force_start,
        "cloudProjectId": (
            str(request.cloud_project_id)
            if request.cloud_project_id is not None
            else None
        ),
        "ephemeral": request.ephemeral,
        "origin": request.origin,
    }
    for key, value in optional_values.items():
        if value is not None:
            payload[key] = value
    if request.runtime_workspace_roots:
        payload["runtimeWorkspaceRoots"] = request.runtime_workspace_roots
    if request.project_plugins:
        payload["projectPlugins"] = request.project_plugins
    if request.additional_skills:
        payload["additionalSkills"] = request.additional_skills
    if request.bot:
        payload["bot"] = request.bot
    compiled_attachments = list(getattr(execution_request, "attachments", []) or [])
    if compiled_attachments:
        payload["attachments"] = compiled_attachments
    if request.model_selection:
        payload["modelSelection"] = request.model_selection.model_dump(
            by_alias=True,
        )
    if request.model_options:
        payload["modelOptions"] = request.model_options
    if request.execution:
        payload["execution"] = request.execution
    if request.initial_goal:
        payload["initialGoal"] = request.initial_goal.model_dump(
            by_alias=True,
            exclude_none=True,
        )
    if request.initial_message_sequence:
        sequence = request.initial_message_sequence.model_dump(by_alias=True)
        ids = {
            context_id
            for step in sequence["steps"]
            for context_id in step["attachmentIds"]
        }
        by_id = {
            attachment["id"]: attachment
            for attachment in _runtime_attachment_payloads(db, user_id, sorted(ids))
        }
        if ids - by_id.keys():
            raise HTTPException(
                status_code=404, detail="Message group attachment is unavailable"
            )
        for step in sequence["steps"]:
            present = {attachment.get("id") for attachment in step["attachments"]}
            step["attachments"].extend(
                by_id[context_id]
                for context_id in dict.fromkeys(step["attachmentIds"])
                if context_id not in present
            )
        payload["initialMessageSequence"] = sequence
    if request.initial_supervisor:
        payload["initialSupervisor"] = (
            request.initial_supervisor.model_dump(by_alias=True, exclude_none=True)
            if request.compile_on_device
            else _materialize_initial_supervisor(
                db=db,
                user_id=user_id,
                runtime=runtime,
                supervisor=request.initial_supervisor,
                shared_agent=shared_agent,
            )
        )
        if request.compile_on_device:
            payload["initialSupervisor"]["modelConfig"] = {}
    if request.side_source:
        payload["sideSource"] = request.side_source.model_dump(
            by_alias=True,
            exclude_none=True,
        )
    if request.workspace_source_task:
        payload["workspaceSourceTask"] = request.workspace_source_task.model_dump(
            by_alias=True,
            exclude_none=True,
        )
    if request.additional_context is not None:
        payload["additionalContext"] = request.additional_context
    return RuntimeTaskCreatePayload.model_validate(payload).model_dump(
        by_alias=True,
        exclude_none=True,
        exclude_defaults=True,
    )


def _runtime_execution_request_payload(execution_request: Any) -> dict[str, Any]:
    payload = execution_request.to_dict()
    if getattr(execution_request, "team_id", None) == 0 and not payload.get(
        "system_prompt"
    ):
        payload.pop("system_prompt", None)
    return payload


async def _register_prepared_runtime_workspace(
    *,
    user_id: int,
    device_id: str,
    workspace_path: str,
    project_name: str,
) -> None:
    payload = {
        "workspacePath": workspace_path,
    }
    normalized_name = project_name.strip() if isinstance(project_name, str) else ""
    if normalized_name:
        payload["label"] = normalized_name
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.workspaces.open",
            payload=payload,
            timeout_seconds=RUNTIME_WORKSPACE_OPEN_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc

    if result.get("success") is False or result.get("accepted") is False:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(result.get("error") or "Runtime workspace registration failed"),
        )


async def open_runtime_workspace(
    *,
    db: Session,
    user_id: int,
    request: RuntimeWorkspaceOpenRequest,
) -> RuntimeWorkspaceOpenResponse:
    """Open/register a runtime workspace without creating a task row or turn."""

    device_id = request.device_id.strip()
    workspace_path = normalize_workspace_path(request.workspace_path)
    _ensure_owned_device(db, user_id, device_id)
    payload = {
        "workspacePath": workspace_path,
    }
    if request.label:
        payload["label"] = request.label.strip()
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.workspaces.open",
            payload=payload,
            timeout_seconds=RUNTIME_WORKSPACE_OPEN_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_workspace_open_response(
        result=result,
        legacy_runtime=request.runtime,
        device_id=device_id,
        workspace_path=workspace_path,
    )


async def rename_runtime_workspace(
    *,
    db: Session,
    user_id: int,
    request: RuntimeWorkspaceRenameRequest,
) -> RuntimeWorkspaceOpenResponse:
    """Rename a runtime workspace project without touching conversations."""

    device_id = request.device_id.strip()
    workspace_path = normalize_workspace_path(request.workspace_path)
    name = request.name.strip()
    if not name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="name is required",
        )
    _ensure_owned_device(db, user_id, device_id)
    payload = {"workspacePath": workspace_path, "label": name}
    project_key = request.project_key.strip() if request.project_key else ""
    if project_key:
        payload["projectKey"] = project_key
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.workspaces.rename",
            payload=payload,
            timeout_seconds=RUNTIME_WORKSPACE_OPEN_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_workspace_open_response(
        result=result,
        legacy_runtime=request.runtime,
        device_id=device_id,
        workspace_path=workspace_path,
    )


async def remove_runtime_workspace(
    *,
    db: Session,
    user_id: int,
    request: RuntimeWorkspaceRemoveRequest,
) -> RuntimeWorkspaceOpenResponse:
    """Remove a runtime workspace project without deleting conversations."""

    device_id = request.device_id.strip()
    workspace_path = normalize_workspace_path(request.workspace_path)
    _ensure_owned_device(db, user_id, device_id)
    payload = {
        "workspacePath": workspace_path,
    }
    project_key = request.project_key.strip() if request.project_key else ""
    if project_key:
        payload["projectKey"] = project_key
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.workspaces.remove",
            payload=payload,
            timeout_seconds=RUNTIME_WORKSPACE_OPEN_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return _runtime_workspace_open_response(
        result=result,
        legacy_runtime=request.runtime,
        device_id=device_id,
        workspace_path=workspace_path,
    )


async def search_runtime_workspace(
    *,
    db: Session,
    user_id: int,
    request: RuntimeWorkspaceSearchRequest,
) -> RuntimeWorkspaceSearchResponse:
    """Search one workspace through its owning online local executor."""

    device_id = request.device_id.strip()
    _ensure_owned_device(db, user_id, device_id)
    payload: dict[str, Any] = {
        "root": normalize_workspace_path(request.root),
        "query": request.query.strip(),
    }
    if request.cancellation_token:
        payload["cancellationToken"] = request.cancellation_token
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.workspace.search",
            payload=payload,
            timeout_seconds=RUNTIME_SEARCH_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return RuntimeWorkspaceSearchResponse.model_validate(result)


async def fork_runtime_task(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskForkRequest,
) -> RuntimeTaskForkResponse:
    """Fork a device-local LocalTask through direct transfer with storage fallback."""

    source = _normalized_address(request.source)
    target_device_id = request.target.device_id.strip()
    target_workspace_path = normalize_workspace_path(request.target.workspace_path)
    _ensure_owned_device(db, user_id, source.device_id)
    _ensure_owned_device(db, user_id, target_device_id)
    source = await _resolve_runtime_task_source_address(
        user_id=user_id,
        source=source,
    )
    _touch_workspace_mapping(db, user_id, source)

    transfer_id = str(uuid4())
    workspace_transfer = await _runtime_fork_workspace_transfer(
        db=db,
        user_id=user_id,
        source=source,
        target_device_id=target_device_id,
        target_workspace_path=target_workspace_path,
        transfer_id=transfer_id,
    )
    import_workspace_path = (
        workspace_transfer.target_workspace_path
        if workspace_transfer
        else target_workspace_path
    )
    prepare_payload = {
        **source.model_dump(by_alias=True),
        "transferId": transfer_id,
    }
    source_direct_hosts = await _runtime_transfer_direct_hosts(
        db=db,
        user_id=user_id,
        device_id=source.device_id,
        peer_device_id=target_device_id,
    )
    prepare_payload["directHosts"] = source_direct_hosts
    if workspace_transfer:
        prepare_payload["workspaceTransfer"] = workspace_transfer.mode

    try:
        package_result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=source.device_id,
            method="runtime.tasks.prepare_fork_transfer",
            payload=prepare_payload,
            timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    _raise_runtime_rpc_failure(package_result)

    fork_package = dict(package_result.get("package") or package_result)
    archive = fork_package.get("archive") if isinstance(fork_package, dict) else None
    if not isinstance(archive, dict):
        fork_package["archive"] = {"transferId": transfer_id}

    try:
        import_result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=target_device_id,
            method="runtime.tasks.import_fork",
            payload={
                "source": source.model_dump(by_alias=True),
                "workspacePath": import_workspace_path,
                "forkPackage": fork_package,
            },
            timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc))
    if import_result.get("success") is False:
        push_transfer_id = str(uuid4())
        push_token = uuid4().hex
        try:
            receiver_result = await runtime_rpc_service.call(
                user_id=user_id,
                device_id=target_device_id,
                method="runtime.tasks.prepare_fork_receiver",
                payload={
                    "transferId": push_transfer_id,
                    "token": push_token,
                    "directHosts": await _runtime_transfer_direct_hosts(
                        db=db,
                        user_id=user_id,
                        device_id=target_device_id,
                        peer_device_id=source.device_id,
                    ),
                },
                timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
            )
        except RuntimeRpcError as exc:
            logger.info(
                "Runtime fork prepare receiver failed: user_id=%s target_device=%s "
                "transfer_id=%s error=%s",
                user_id,
                target_device_id,
                push_transfer_id,
                exc,
            )
            receiver_result = {"success": False, "error": str(exc)}

        if receiver_result.get("success") is not False:
            upload_urls = receiver_result.get("uploadUrls")
            usable_upload_urls = [
                url for url in upload_urls or [] if isinstance(url, str) and url.strip()
            ]
            if usable_upload_urls:
                try:
                    push_result = await runtime_rpc_service.call(
                        user_id=user_id,
                        device_id=source.device_id,
                        method="runtime.tasks.push_fork_transfer",
                        payload={
                            "transferId": transfer_id,
                            "uploadUrls": usable_upload_urls,
                            "uploadToken": push_token,
                        },
                        timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
                    )
                except RuntimeRpcError as exc:
                    logger.info(
                        "Runtime fork direct push failed: user_id=%s source_device=%s "
                        "target_device=%s transfer_id=%s upload_urls=%s error=%s",
                        user_id,
                        source.device_id,
                        target_device_id,
                        transfer_id,
                        usable_upload_urls,
                        exc,
                    )
                    push_result = {"success": False, "error": str(exc)}
            else:
                logger.info(
                    "Runtime fork direct receiver returned no upload URLs: user_id=%s "
                    "source_device=%s target_device=%s transfer_id=%s",
                    user_id,
                    source.device_id,
                    target_device_id,
                    push_transfer_id,
                )
                push_result = {"success": False, "error": "No direct upload URLs"}
            if push_result.get("success") is not False:
                archive = fork_package.get("archive")
                if isinstance(archive, dict):
                    archive["localTransferId"] = push_transfer_id
                else:
                    fork_package["archive"] = {"localTransferId": push_transfer_id}
                try:
                    import_result = await runtime_rpc_service.call(
                        user_id=user_id,
                        device_id=target_device_id,
                        method="runtime.tasks.import_fork",
                        payload={
                            "source": source.model_dump(by_alias=True),
                            "workspacePath": import_workspace_path,
                            "forkPackage": fork_package,
                        },
                        timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
                    )
                except RuntimeRpcError as exc:
                    raise HTTPException(
                        status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
                    ) from exc

    if import_result.get("success") is False:
        object_key = f"runtime-task-transfers/{user_id}/{transfer_id}.tar.gz"
        try:
            upload_url, _upload_expires_at = (
                object_storage_presign_service.generate_upload_url(
                    bucket=settings.WORKSPACE_ARCHIVE_BUCKET,
                    object_key=object_key,
                    expires_seconds=settings.PUBLISH_PRESIGNED_UPLOAD_EXPIRE_SECONDS,
                )
            )
            download_url, _download_expires_at = (
                object_storage_presign_service.generate_download_url(
                    bucket=settings.WORKSPACE_ARCHIVE_BUCKET,
                    object_key=object_key,
                    expires_seconds=settings.PUBLISH_PRESIGNED_UPLOAD_EXPIRE_SECONDS,
                )
            )
        except Exception as exc:
            logger.warning(
                "Runtime fork object storage fallback unavailable: user_id=%s "
                "source_device=%s target_device=%s transfer_id=%s error=%s",
                user_id,
                source.device_id,
                target_device_id,
                transfer_id,
                exc,
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=(
                    "Runtime fork direct transfer failed and object storage fallback "
                    "is not configured"
                ),
            ) from exc
        try:
            upload_result = await runtime_rpc_service.call(
                user_id=user_id,
                device_id=source.device_id,
                method="runtime.tasks.upload_fork_transfer",
                payload={
                    "transferId": transfer_id,
                    "uploadUrl": upload_url,
                },
                timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
            )
        except RuntimeRpcError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
            ) from exc
        _raise_runtime_rpc_failure(upload_result)
        archive = fork_package.get("archive")
        if isinstance(archive, dict):
            archive.pop("localTransferId", None)
            archive["downloadUrl"] = download_url
        else:
            fork_package["archive"] = {
                "transferId": transfer_id,
                "downloadUrl": download_url,
            }
        try:
            import_result = await runtime_rpc_service.call(
                user_id=user_id,
                device_id=target_device_id,
                method="runtime.tasks.import_fork",
                payload={
                    "source": source.model_dump(by_alias=True),
                    "workspacePath": import_workspace_path,
                    "forkPackage": fork_package,
                },
                timeout_seconds=RUNTIME_FORK_TIMEOUT_SECONDS,
            )
        except RuntimeRpcError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
            ) from exc

    response = _runtime_fork_response(
        result=import_result,
        source=source,
        target_device_id=target_device_id,
        target_workspace_path=import_workspace_path,
        fallback_runtime=str(fork_package.get("sourceRuntime") or "codex"),
    )
    if response.accepted:
        _touch_workspace_mapping(db, user_id, response.target)
    return response


def _get_active_project(
    db: Session,
    user_id: int,
    project_id: int,
    client_origin: Optional[str],
) -> Project:
    query = db.query(Project).filter(
        Project.id == project_id,
        Project.user_id == user_id,
        Project.is_active == True,
    )
    if client_origin:
        query = query.filter(Project.client_origin == client_origin)
    project = query.first()
    if not project:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Project not found",
        )
    return project


async def _prepare_plain_workspace_path(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
    action: str,
) -> str:
    status_payload = await _read_project_folder_status(
        db=db,
        user_id=user_id,
        device_id=device_id,
        workspace_path=workspace_path,
    )
    if action == "create":
        if status_payload.get("exists"):
            _ensure_selectable_directory(status_payload)
            if status_payload.get("isEmpty"):
                return "created"
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Project folder already exists",
            )
        mkdir_result = await execute_configured_device_command(
            db=db,
            user_id=user_id,
            device_id=device_id,
            command_key="mkdir_p",
            args=[workspace_path],
            timeout_seconds=30,
        )
        _raise_for_failed_device_command(
            mkdir_result, "Failed to create project folder"
        )
        return "created"

    _ensure_selectable_directory(status_payload)
    return "selected"


async def _prepare_git_workspace_path(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
    git_url: str,
    branch: Optional[str],
    git_domain: Optional[str],
    action: str,
) -> str:
    status_payload = await _read_project_folder_status(
        db=db,
        user_id=user_id,
        device_id=device_id,
        workspace_path=workspace_path,
    )
    if not status_payload.get("exists") or status_payload.get("isEmpty"):
        await _clone_git_workspace_path(
            db=db,
            user_id=user_id,
            device_id=device_id,
            workspace_path=workspace_path,
            git_url=git_url,
            branch=branch,
            git_domain=git_domain,
        )
        return "cloned"

    _ensure_selectable_directory(status_payload)
    if not status_payload.get("isGitRepo"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Project folder has existing content and is not a Git repository",
        )
    remote_url = str(status_payload.get("remoteUrl") or "")
    if not _git_urls_match(remote_url, git_url):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Project folder is linked to another repository",
        )
    await _reuse_git_workspace_path(
        db=db,
        user_id=user_id,
        device_id=device_id,
        workspace_path=workspace_path,
        branch=branch,
        git_domain=git_domain,
    )
    return "reused_git"


async def _read_project_folder_status(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
) -> dict[str, Any]:
    result = await execute_configured_device_command(
        db=db,
        user_id=user_id,
        device_id=device_id,
        command_key="project_folder_status",
        args=[workspace_path],
        timeout_seconds=30,
    )
    _raise_for_failed_device_command(result, "Failed to inspect project folder")
    stdout = result.get("stdout")
    if isinstance(stdout, dict):
        return stdout
    if isinstance(stdout, str):
        try:
            parsed = json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Invalid project folder status response: {exc}",
            ) from exc
        if isinstance(parsed, dict):
            return parsed
    raise HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail="Invalid project folder status response",
    )


def _ensure_selectable_directory(status_payload: dict[str, Any]) -> None:
    if not status_payload.get("exists"):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Project folder does not exist",
        )
    if not status_payload.get("isDirectory"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Project folder path is not a directory",
        )


async def _clone_git_workspace_path(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
    git_url: str,
    branch: Optional[str],
    git_domain: Optional[str],
) -> None:
    parent_path = posixpath.dirname(workspace_path)
    if parent_path and parent_path != ".":
        mkdir_result = await execute_configured_device_command(
            db=db,
            user_id=user_id,
            device_id=device_id,
            command_key="mkdir_p",
            args=[parent_path],
            timeout_seconds=30,
        )
        _raise_for_failed_device_command(mkdir_result, "Failed to create parent folder")

    clone_result = await execute_configured_device_command(
        db=db,
        user_id=user_id,
        device_id=device_id,
        command_key="git_clone",
        args=_build_git_clone_args(git_url, branch, workspace_path),
        timeout_seconds=DEVICE_WORKSPACE_PREPARE_TIMEOUT_SECONDS,
        max_output_bytes=5 * 1024 * 1024,
    )
    _raise_for_failed_device_command(clone_result, "Failed to clone Git repository")
    await _configure_git_workspace_identity(
        db=db,
        user_id=user_id,
        device_id=device_id,
        workspace_path=workspace_path,
        git_domain=git_domain,
    )


async def _reuse_git_workspace_path(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
    branch: Optional[str],
    git_domain: Optional[str],
) -> None:
    fetch_result = await execute_configured_device_command(
        db=db,
        user_id=user_id,
        device_id=device_id,
        command_key="git_fetch",
        path=workspace_path,
        timeout_seconds=DEVICE_WORKSPACE_PREPARE_TIMEOUT_SECONDS,
        max_output_bytes=5 * 1024 * 1024,
    )
    _raise_for_failed_device_command(fetch_result, "Failed to fetch Git repository")
    if branch and branch.strip():
        checkout_result = await execute_configured_device_command(
            db=db,
            user_id=user_id,
            device_id=device_id,
            command_key="git_checkout",
            path=workspace_path,
            args=[branch.strip()],
            timeout_seconds=30,
        )
        _raise_for_failed_device_command(checkout_result, "Failed to checkout branch")
    await _configure_git_workspace_identity(
        db=db,
        user_id=user_id,
        device_id=device_id,
        workspace_path=workspace_path,
        git_domain=git_domain,
    )


async def _configure_git_workspace_identity(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
    git_domain: Optional[str],
) -> None:
    git_user_name, git_user_email = _resolve_user_git_identity(
        db,
        user_id=user_id,
        git_domain=git_domain,
    )
    if not git_user_name or not git_user_email:
        return
    for key, value in (("user.name", git_user_name), ("user.email", git_user_email)):
        config_result = await execute_configured_device_command(
            db=db,
            user_id=user_id,
            device_id=device_id,
            command_key="git_config",
            path=workspace_path,
            args=[key, value],
            timeout_seconds=30,
        )
        _raise_for_failed_device_command(
            config_result, f"Failed to configure Git {key}"
        )


def _resolve_user_git_identity(
    db: Session,
    *,
    user_id: int,
    git_domain: Optional[str],
) -> tuple[Optional[str], Optional[str]]:
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        return None, None

    git_info_list = user.git_info or []
    if not isinstance(git_info_list, list):
        git_info_list = [git_info_list] if git_info_list else []
    if not git_info_list:
        return None, None

    matched_git_info = None
    if git_domain:
        for git_info in git_info_list:
            if str(git_info.get("git_domain") or "") == git_domain:
                matched_git_info = git_info
                break
    if not matched_git_info:
        matched_git_info = git_info_list[0]

    git_login = matched_git_info.get("git_login")
    git_email = matched_git_info.get("git_email")
    git_id = matched_git_info.get("git_id")
    if not git_email and git_id and git_login:
        git_email = f"{git_id}+{git_login}@users.noreply.github.com"
    return git_login, git_email


def _build_git_clone_args(
    git_url: str,
    branch: Optional[str],
    checkout_path: str,
) -> list[str]:
    args: list[str] = []
    if branch and branch.strip():
        args.extend(["--branch", branch.strip(), "--single-branch"])
    args.extend([git_url, checkout_path])
    return args


def _git_urls_match(left: str, right: str) -> bool:
    return _normalize_git_url(left) == _normalize_git_url(right)


def _normalize_git_url(url: str) -> str:
    value = url.strip()
    if value.startswith("git@") and ":" in value:
        host, path = value[4:].split(":", 1)
        value = f"https://{host}/{path}"
    parsed = urlparse(value)
    if parsed.scheme and parsed.netloc:
        value = f"{parsed.netloc}{parsed.path}"
    return value.lower().removesuffix(".git").rstrip("/")


def _raise_for_failed_device_command(result: dict[str, Any], message: str) -> None:
    if bool(result.get("success")) and result.get("exit_code") == 0:
        return
    detail = str(result.get("stderr") or result.get("error") or message)
    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


def _runtime_send_response(
    result: dict[str, Any],
    local_task_id: str,
) -> RuntimeSendResponse:
    if result.get("success") is False:
        return RuntimeSendResponse(
            accepted=False,
            taskId=str(result.get("taskId") or local_task_id),
            code=result.get("code"),
            error=str(result.get("error") or "Runtime send failed"),
        )
    return RuntimeSendResponse(
        accepted=bool(result.get("accepted", True)),
        taskId=str(result.get("taskId") or local_task_id),
        status=result.get("status"),
        queuePosition=result.get("queuePosition"),
        turnId=result.get("turnId") or result.get("turn_id"),
        guidanceId=result.get("guidanceId") or result.get("guidance_id"),
        sequenceQueued=result.get("sequenceQueued"),
        sequenceRevision=result.get("sequenceRevision"),
        code=result.get("code"),
        error=result.get("error"),
    )


def _runtime_guidance_response(
    result: dict[str, Any],
    local_task_id: str,
) -> RuntimeGuidanceResponse:
    success = result.get("success")
    accepted = bool(result.get("accepted", success is not False))
    return RuntimeGuidanceResponse(
        accepted=accepted,
        success=success is not False,
        taskId=str(result.get("taskId") or local_task_id),
        guidanceId=result.get("guidanceId") or result.get("guidance_id"),
        turnId=result.get("turnId") or result.get("turn_id"),
        error=result.get("error"),
        code=result.get("code"),
    )


def _runtime_archive_response(
    result: dict[str, Any],
    address: RuntimeTaskAddress,
) -> RuntimeTaskArchiveResponse:
    if result.get("success") is False:
        return RuntimeTaskArchiveResponse(
            accepted=False,
            taskId=str(result.get("taskId") or address.local_task_id),
            workspacePath=result.get("workspacePath") or address.workspace_path,
            error=str(result.get("error") or "Runtime archive failed"),
        )
    return RuntimeTaskArchiveResponse(
        accepted=bool(result.get("accepted", True)),
        taskId=str(result.get("taskId") or address.local_task_id),
        workspacePath=result.get("workspacePath") or address.workspace_path,
        cleaned=result.get("cleaned"),
        cleanupError=result.get("cleanupError"),
        error=result.get("error"),
    )


def _runtime_cancel_response(
    result: dict[str, Any],
    address: RuntimeTaskAddress,
) -> RuntimeTaskCancelResponse:
    if result.get("success") is False:
        return RuntimeTaskCancelResponse(
            accepted=False,
            taskId=str(result.get("taskId") or address.local_task_id),
            workspacePath=result.get("workspacePath") or address.workspace_path,
            error=str(result.get("error") or "Runtime cancel failed"),
        )
    return RuntimeTaskCancelResponse(
        accepted=bool(result.get("accepted", True)),
        taskId=str(result.get("taskId") or address.local_task_id),
        workspacePath=result.get("workspacePath") or address.workspace_path,
        error=result.get("error"),
    )


def _im_notification_session_out(
    session: IMPrivateSession,
) -> RuntimeIMNotificationSession:
    return RuntimeIMNotificationSession(
        sessionKey=session.session_key,
        channelType=session.channel_type,
        channelLabel=im_session_service.get_channel_label(session.channel_type),
        channelId=session.channel_id,
        conversationId=session.conversation_id,
        senderId=session.sender_id,
        displayName=session.display_name,
    )


async def _load_user_im_session(
    user_id: int,
    session_key: str | None,
) -> IMPrivateSession | None:
    if not session_key:
        return None
    session = await im_session_service.get_session(session_key)
    if session is None or session.user_id != user_id:
        return None
    return session


async def _load_user_im_sessions(
    user_id: int,
    session_keys: list[str],
) -> list[IMPrivateSession]:
    sessions: list[IMPrivateSession] = []
    for session_key in session_keys:
        session = await _load_user_im_session(user_id, session_key)
        if session is not None:
            sessions.append(session)
    return sessions


def _runtime_task_address_from_notification_key(task_key: str) -> RuntimeTaskAddress:
    try:
        device_id, local_task_id = task_key.split("\0", 1)
    except ValueError:
        device_id = ""
        local_task_id = task_key
    return RuntimeTaskAddress(deviceId=device_id, localTaskId=local_task_id)


def _runtime_create_response(
    result: dict[str, Any],
    runtime: str,
    device_id: str,
    workspace_path: str,
    workspace_source: str = "local_path",
) -> RuntimeTaskCreateResponse:
    response_workspace_path = _runtime_create_workspace_path(
        result=result,
        source_workspace_path=workspace_path,
        workspace_source=workspace_source,
    )
    workspace_pending = result.get("workspacePending") is True
    if (
        workspace_source == "git_worktree"
        and response_workspace_path is None
        and not workspace_pending
    ):
        error_code = _runtime_result_error_code(result) or "worktree_prepare_failed"
        return RuntimeTaskCreateResponse(
            accepted=False,
            deviceId=str(result.get("deviceId") or device_id),
            taskId=str(result.get("taskId") or ""),
            workspacePath="",
            runtime=result.get("runtime") or runtime,
            error=str(
                result.get("error")
                or "Git worktree preparation did not return an independent workspacePath"
            ),
            errorCode=error_code,
        )

    resolved_workspace_path = (
        "" if workspace_pending else response_workspace_path or workspace_path
    )
    runtime_handle = result.get("runtimeHandle") or result.get("runtime_handle")
    if not isinstance(runtime_handle, dict):
        runtime_handle = None
    if result.get("success") is False:
        return RuntimeTaskCreateResponse(
            accepted=False,
            deviceId=str(result.get("deviceId") or device_id),
            taskId=str(result.get("taskId") or ""),
            workspacePath=resolved_workspace_path,
            runtime=result.get("runtime") or runtime,
            runtimeHandle=runtime_handle,
            error=str(result.get("error") or "Runtime task creation failed"),
            errorCode=_runtime_result_error_code(result),
        )
    return RuntimeTaskCreateResponse(
        accepted=bool(result.get("accepted", True)),
        deviceId=str(result.get("deviceId") or device_id),
        taskId=str(result.get("taskId") or ""),
        workspacePath=resolved_workspace_path,
        workspacePending=workspace_pending,
        runtime=result.get("runtime") or runtime,
        runtimeHandle=runtime_handle,
        error=result.get("error"),
        errorCode=_runtime_result_error_code(result),
    )


def _runtime_create_workspace_path(
    *,
    result: dict[str, Any],
    source_workspace_path: str,
    workspace_source: str,
) -> Optional[str]:
    raw_workspace_path = result.get("workspacePath")
    if workspace_source != "git_worktree":
        if raw_workspace_path:
            return str(raw_workspace_path)
        return None
    if not isinstance(raw_workspace_path, str) or not raw_workspace_path.strip():
        return None

    result_workspace_path = normalize_workspace_path(raw_workspace_path)
    if result_workspace_path == normalize_workspace_path(source_workspace_path):
        return None
    return result_workspace_path


def _runtime_result_error_code(result: dict[str, Any]) -> Optional[str]:
    for key in ("errorCode", "error_code", "code"):
        value = result.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _runtime_workspace_open_response(
    *,
    result: dict[str, Any],
    legacy_runtime: Optional[str],
    device_id: str,
    workspace_path: str,
) -> RuntimeWorkspaceOpenResponse:
    runtime = (result.get("runtime") or legacy_runtime) if legacy_runtime else None
    if result.get("success") is False:
        return RuntimeWorkspaceOpenResponse(
            accepted=False,
            deviceId=str(result.get("deviceId") or device_id),
            workspacePath=str(result.get("workspacePath") or workspace_path),
            runtime=runtime,
            threadId=result.get("threadId"),
            error=str(result.get("error") or "Runtime workspace open failed"),
        )
    return RuntimeWorkspaceOpenResponse(
        accepted=bool(result.get("accepted", True)),
        deviceId=str(result.get("deviceId") or device_id),
        workspacePath=str(result.get("workspacePath") or workspace_path),
        runtime=runtime,
        threadId=result.get("threadId"),
        error=result.get("error"),
    )


def _runtime_fork_response(
    *,
    result: dict[str, Any],
    source: RuntimeTaskAddress,
    target_device_id: str,
    target_workspace_path: str,
    fallback_runtime: str,
) -> RuntimeTaskForkResponse:
    target = RuntimeTaskAddress(
        deviceId=str(result.get("deviceId") or target_device_id),
        workspacePath=str(result.get("workspacePath") or target_workspace_path),
        taskId=str(result.get("taskId") or ""),
    )
    if result.get("success") is False:
        return RuntimeTaskForkResponse(
            accepted=False,
            source=source,
            target=target,
            runtime=str(result.get("runtime") or fallback_runtime),
            error=str(result.get("error") or "Runtime task fork failed"),
        )
    return RuntimeTaskForkResponse(
        accepted=bool(result.get("accepted", True)),
        source=source,
        target=target,
        runtime=str(result.get("runtime") or fallback_runtime),
        error=result.get("error"),
    )


async def _resolve_runtime_task_source_address(
    *,
    user_id: int,
    source: RuntimeTaskAddress,
) -> RuntimeTaskAddress:
    if source.workspace_path:
        return source
    workspace_path = await _runtime_task_workspace_path(
        user_id=user_id,
        address=source,
    )
    if not workspace_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Runtime task workspacePath not found",
        )
    return RuntimeTaskAddress(
        deviceId=source.device_id,
        workspacePath=workspace_path,
        localTaskId=source.local_task_id,
    )


async def _runtime_task_workspace_path(
    *,
    user_id: int,
    address: RuntimeTaskAddress,
) -> Optional[str]:
    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=address.device_id,
            method="runtime.tasks.list",
            payload={},
            timeout_seconds=RUNTIME_LIST_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to resolve runtime task workspacePath: {exc}",
        ) from exc
    _raise_runtime_rpc_failure(result)
    return _workspace_path_for_runtime_task(result, address.local_task_id)


def _workspace_path_for_runtime_task(
    result: dict[str, Any],
    local_task_id: str,
) -> Optional[str]:
    expected_task_id = str(local_task_id).strip()
    if not expected_task_id:
        return None
    for workspace in _iter_runtime_workspaces(result):
        workspace_path = normalize_workspace_path(workspace["workspacePath"])
        for task in workspace["tasks"]:
            if not isinstance(task, dict):
                continue
            task_id = str(task.get("taskId") or "")
            if task_id.strip() != expected_task_id:
                continue
            task_path = task.get("workspacePath") or task.get("workspace_path")
            if isinstance(task_path, str) and task_path.strip():
                return normalize_workspace_path(task_path)
            return workspace_path
    return None


def _raise_runtime_rpc_failure(result: dict[str, Any]) -> None:
    if result.get("success") is not False:
        return
    raise HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail=str(result.get("error") or "Runtime RPC failed"),
    )


async def _runtime_fork_workspace_transfer(
    *,
    db: Session,
    user_id: int,
    source: RuntimeTaskAddress,
    target_device_id: str,
    target_workspace_path: str,
    transfer_id: str,
) -> Optional[RuntimeForkWorkspaceTransfer]:
    mappings = list_device_workspace_kinds(db=db, user_id=user_id)
    target_project_id = _project_id_for_runtime_workspace(
        mappings=mappings,
        device_id=target_device_id,
        workspace_path=target_workspace_path,
    )
    if target_project_id is None:
        return None
    source_commit = await _runtime_git_workspace_transfer_source_commit(
        db=db,
        user_id=user_id,
        source=source,
        target_device_id=target_device_id,
        target_workspace_path=target_workspace_path,
    )
    if not source_commit:
        return None
    target_worktree_path = _runtime_fork_git_worktree_path(
        target_workspace_path=target_workspace_path,
        transfer_id=transfer_id,
    )
    if target_worktree_path != target_workspace_path:
        await _prepare_runtime_fork_git_worktree(
            db=db,
            user_id=user_id,
            target_device_id=target_device_id,
            target_workspace_path=target_workspace_path,
            target_worktree_path=target_worktree_path,
            source_commit=source_commit,
        )
    return RuntimeForkWorkspaceTransfer(
        mode="git_workspace",
        target_workspace_path=target_worktree_path,
        source_commit=source_commit,
    )


async def _runtime_transfer_direct_hosts(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    peer_device_id: str,
) -> list[str]:
    hosts: list[str] = []
    try:
        online_info = await device_service.get_device_online_info(user_id, device_id)
    except RedisError as exc:
        logger.warning(
            "runtime_transfer_direct_hosts_unavailable reason=redis_error "
            "user_id=%s device_id=%s error=%s",
            user_id,
            device_id,
            exc,
        )
        return []
    if isinstance(online_info, dict):
        _append_runtime_transfer_host(hosts, online_info.get("runtime_transfer_host"))
        _append_runtime_transfer_host(hosts, online_info.get("client_ip"))

    if device_id != peer_device_id:
        hosts = [host for host in hosts if not _is_loopback_transfer_host(host)]
    return list(dict.fromkeys(hosts))


def _append_runtime_transfer_host(hosts: list[str], value: Any) -> None:
    if not isinstance(value, str):
        return
    host = value.strip()
    if not host:
        return
    hosts.append(host)


def _is_loopback_transfer_host(host: str) -> bool:
    normalized = host.strip().lower()
    return (
        normalized == "localhost"
        or normalized == "::1"
        or normalized.startswith("127.")
    )


async def _runtime_git_workspace_transfer_source_commit(
    *,
    db: Session,
    user_id: int,
    source: RuntimeTaskAddress,
    target_device_id: str,
    target_workspace_path: str,
) -> Optional[str]:
    if not source.workspace_path:
        return None
    source_status = await _runtime_git_status(
        db=db,
        user_id=user_id,
        device_id=source.device_id,
        workspace_path=source.workspace_path,
    )
    target_status = await _runtime_git_status(
        db=db,
        user_id=user_id,
        device_id=target_device_id,
        workspace_path=target_workspace_path,
    )
    if not source_status or not target_status:
        return None
    source_origin = _normalize_git_remote_url(source_status.get("remoteUrl"))
    target_origin = _normalize_git_remote_url(target_status.get("remoteUrl"))
    if not source_origin or source_origin != target_origin:
        return None
    source_commit = _string_value(source_status.get("headCommit"))
    if not source_commit:
        return None
    available = await _runtime_git_commit_available(
        db=db,
        user_id=user_id,
        device_id=target_device_id,
        workspace_path=target_workspace_path,
        commit=source_commit,
    )
    return source_commit if available else None


async def _prepare_runtime_fork_git_worktree(
    *,
    db: Session,
    user_id: int,
    target_device_id: str,
    target_workspace_path: str,
    target_worktree_path: str,
    source_commit: str,
) -> None:
    result = await execute_configured_device_command(
        db=db,
        user_id=user_id,
        device_id=target_device_id,
        command_key="git_worktree_add",
        args=[target_workspace_path, target_worktree_path, source_commit],
        timeout_seconds=DEVICE_WORKSPACE_PREPARE_TIMEOUT_SECONDS,
        max_output_bytes=5 * 1024 * 1024,
    )
    _raise_for_failed_device_command(result, "Failed to prepare Git worktree")


def _runtime_fork_git_worktree_path(
    *,
    target_workspace_path: str,
    transfer_id: str,
) -> str:
    normalized_target = normalize_workspace_path(target_workspace_path)
    if _parse_runtime_worktree_path(normalized_target):
        return normalized_target

    worktree_id = _runtime_fork_worktree_id(transfer_id)
    project_dir_name = _path_basename(normalized_target)
    relative_worktree_path = posixpath.join(
        WORKTREE_ROOT_DIR,
        worktree_id,
        project_dir_name,
    )

    parts = [part for part in normalized_target.split("/") if part]
    if "projects" in parts:
        project_root_index = parts.index("projects")
        prefix_parts = parts[:project_root_index]
        if normalized_target.startswith("/"):
            prefix = "/" + "/".join(prefix_parts) if prefix_parts else "/"
            return _join_device_path(prefix, relative_worktree_path)
        if not prefix_parts:
            return relative_worktree_path
        return _join_device_path("/".join(prefix_parts), relative_worktree_path)

    parent = posixpath.dirname(normalized_target)
    return _join_device_path(parent, relative_worktree_path)


def _runtime_fork_worktree_id(transfer_id: str) -> str:
    normalized = re.sub(r"[^A-Za-z0-9._-]+", "-", transfer_id.strip()).strip("-")
    if normalized and RUNTIME_WORKTREE_ID_PATTERN.fullmatch(normalized):
        return normalized
    return uuid4().hex


def _join_device_path(root: str, relative_path: str) -> str:
    return f"{root.rstrip('/')}/{relative_path.strip('/')}"


async def _runtime_git_status(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
) -> Optional[dict[str, Any]]:
    try:
        status_payload = await _read_project_folder_status(
            db=db,
            user_id=user_id,
            device_id=device_id,
            workspace_path=workspace_path,
        )
    except Exception:
        return None
    if not status_payload.get("isGitRepo"):
        return None
    return status_payload


async def _runtime_git_commit_available(
    *,
    db: Session,
    user_id: int,
    device_id: str,
    workspace_path: str,
    commit: str,
) -> bool:
    try:
        result = await execute_configured_device_command(
            db=db,
            user_id=user_id,
            device_id=device_id,
            command_key="git_commit_available",
            args=[workspace_path, commit],
            timeout_seconds=30,
        )
    except Exception:
        return False
    return result.get("success") is not False and int(result.get("exit_code", 1)) == 0


def _normalize_git_remote_url(value: Any) -> Optional[str]:
    text = _string_value(value)
    if not text:
        return None
    if text.startswith("git@") and ":" in text:
        host_part, path_part = text.split(":", maxsplit=1)
        host = host_part.removeprefix("git@").lower()
        path = path_part.strip().strip("/")
        if path.endswith(".git"):
            path = path[:-4]
        return f"{host}/{path}" if host and path else None

    parsed = urlparse(text)
    if parsed.scheme and parsed.netloc:
        host = parsed.hostname or parsed.netloc.rsplit("@", maxsplit=1)[-1]
        path = parsed.path.strip("/")
        if path.endswith(".git"):
            path = path[:-4]
        return f"{host.lower()}/{path}" if host and path else None

    normalized = text.strip().strip("/")
    if normalized.endswith(".git"):
        normalized = normalized[:-4]
    return normalized or None


def _string_value(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _device_workspace_mapping_for_path(
    *,
    mappings: list[DeviceWorkspaceResponse],
    device_id: str,
    workspace_path: str,
) -> Optional[DeviceWorkspaceResponse]:
    try:
        normalized_workspace_path = normalize_workspace_path(workspace_path)
    except ValueError:
        return None
    for mapping in mappings:
        if (
            mapping.device_id == device_id
            and mapping.workspace_path == normalized_workspace_path
        ):
            return mapping
    return None


def _project_id_for_runtime_workspace(
    *,
    mappings: list[DeviceWorkspaceResponse],
    device_id: str,
    workspace_path: Optional[str],
) -> Optional[int]:
    if not workspace_path:
        return None
    try:
        normalized_workspace_path = normalize_workspace_path(workspace_path)
    except ValueError:
        return None
    for mapping in mappings:
        if (
            mapping.device_id == device_id
            and mapping.workspace_path == normalized_workspace_path
        ):
            return mapping.project_id

    worktree = _parse_runtime_worktree_path(normalized_workspace_path)
    if worktree is None:
        return None
    for mapping in mappings:
        if mapping.device_id != device_id:
            continue
        if (
            _path_basename(mapping.workspace_path).lower()
            == worktree.project_dir_name.lower()
        ):
            return mapping.project_id
    return None


async def _list_online_runtime_workspaces(
    *,
    user_id: int,
    devices: list[dict[str, Any]],
    pending_only: bool = False,
) -> dict[RuntimeWorkspaceListingKey, RuntimeWorkspaceListing]:
    started_at = time.perf_counter()
    online_devices = [
        device
        for device in devices
        if str(device.get("device_id") or "")
        and _device_status(device) in {"online", "busy"}
    ]
    results = await asyncio.gather(
        *[
            _list_runtime_workspaces_for_device(
                user_id=user_id, device=device, pending_only=pending_only
            )
            for device in online_devices
        ],
        return_exceptions=True,
    )

    grouped: dict[RuntimeWorkspaceListingKey, RuntimeWorkspaceListing] = {}
    owner_locations: set[tuple[str, str]] = set()
    projections: set[RuntimeWorkspaceListingKey] = set()
    for result in results:
        if isinstance(result, Exception):
            if pending_only:
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail="Failed to read pending runtime work",
                ) from result
            logger.warning(
                "[RuntimeWork] Failed to list runtime workspaces from device: user_id=%s error_type=%s",
                user_id,
                result.__class__.__name__,
            )
            continue
        for key, listing in result.items():
            owner_device_id, workspace_path, _ = key
            existing = grouped.get(key)
            if listing.reporting_device_id == owner_device_id:
                owner_locations.add((owner_device_id, workspace_path))
                grouped[key] = listing
                projections.discard(key)
            elif existing is None or existing.reporting_device_id != owner_device_id:
                grouped[key] = listing
                projections.add(key)
    for key in projections:
        if (key[0], key[1]) in owner_locations:
            del grouped[key]

    logger.info(
        "[RuntimeWork] Listed runtime workspaces: user_id=%s online_devices=%s workspace_count=%s task_count=%s elapsed_ms=%s",
        user_id,
        len(online_devices),
        len(grouped),
        sum(len(listing.local_tasks) for listing in grouped.values()),
        int((time.perf_counter() - started_at) * 1000),
    )
    return grouped


@trace_async("runtime_work.list_device", tracer_name="backend")
async def _list_runtime_workspaces_for_device(
    *,
    user_id: int,
    device: dict[str, Any],
    pending_only: bool = False,
) -> dict[RuntimeWorkspaceListingKey, RuntimeWorkspaceListing]:
    started_at = time.perf_counter()
    device_id = str(device.get("device_id") or "")
    if not device_id:
        return {}

    try:
        result = await runtime_rpc_service.call(
            user_id=user_id,
            device_id=device_id,
            method="runtime.tasks.list",
            payload={"pendingOnly": True} if pending_only else {},
            timeout_seconds=RUNTIME_LIST_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        if pending_only:
            raise
        logger.warning(
            "[RuntimeWork] Runtime workspace list failed: user_id=%s device_id=%s elapsed_ms=%s error=%s",
            user_id,
            device_id,
            int((time.perf_counter() - started_at) * 1000),
            str(exc),
        )
        return {}

    if pending_only:
        _raise_runtime_rpc_failure(result)
    grouped: dict[RuntimeWorkspaceListingKey, RuntimeWorkspaceListing] = {}
    for order_index, workspace in enumerate(_iter_runtime_workspaces(result)):
        workspace_path = normalize_workspace_path(workspace["workspacePath"])
        workspace_source = _runtime_workspace_source(workspace)
        remote_host_id = _runtime_workspace_remote_host_id(workspace)
        owner_device_id = _runtime_workspace_owner_device_id(
            reporting_device_id=device_id,
            workspace_source=workspace_source,
            remote_host_id=remote_host_id,
        )
        tasks = [
            LocalTaskSummary.model_validate(
                {
                    **task,
                    **_runtime_task_kind_fields(
                        task,
                        normalize_workspace_path(
                            str(task.get("workspacePath") or workspace_path)
                        ),
                    ),
                    "workspacePath": normalize_workspace_path(
                        str(task.get("workspacePath") or workspace_path)
                    ),
                }
            )
            for task in workspace["tasks"]
            if isinstance(task, dict)
        ]
        owner_project_key = (
            workspace["projectKey"]
            if owner_device_id == device_id and workspace_source != "remote"
            else None
        )
        grouped[(owner_device_id, workspace_path, owner_project_key)] = (
            RuntimeWorkspaceListing(
                reporting_device_id=device_id,
                local_tasks=tasks,
                order_index=order_index,
                label=_runtime_workspace_label(workspace),
                workspace_source=workspace_source,
                remote_host_id=remote_host_id,
                workspace_kind=workspace["workspaceKind"],
            )
        )

    logger.info(
        "[RuntimeWork] Runtime workspace list completed: user_id=%s device_id=%s workspace_count=%s task_count=%s elapsed_ms=%s",
        user_id,
        device_id,
        len(grouped),
        sum(len(listing.local_tasks) for listing in grouped.values()),
        int((time.perf_counter() - started_at) * 1000),
    )
    return grouped


def _runtime_workspace_owner_device_id(
    *,
    reporting_device_id: str,
    workspace_source: Optional[str],
    remote_host_id: Optional[str],
) -> str:
    if workspace_source == "remote" and remote_host_id:
        return remote_host_id
    return reporting_device_id


def _archived_list_payload(
    request: ArchivedConversationsListRequest,
) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    if request.workspace_path:
        payload["workspacePath"] = normalize_workspace_path(request.workspace_path)
    if request.search:
        payload["search"] = request.search.strip()
    return payload


def _archived_project_lookup(
    db: Session,
    user_id: int,
) -> dict[tuple[str, str], dict[str, Any]]:
    mappings = list_device_workspace_kinds(db=db, user_id=user_id)
    project_ids = {mapping.project_id for mapping in mappings}
    projects = (
        db.query(Project)
        .filter(
            Project.user_id == user_id,
            Project.id.in_(project_ids),
            Project.is_active == True,
        )
        .all()
        if project_ids
        else []
    )
    projects_by_id = {project.id: project for project in projects}
    lookup: dict[tuple[str, str], dict[str, Any]] = {}
    for mapping in mappings:
        workspace_path = normalize_workspace_path(mapping.workspace_path)
        project = projects_by_id.get(mapping.project_id)
        lookup[(mapping.device_id, workspace_path)] = {
            "projectId": mapping.project_id,
            "projectKey": f"project:{mapping.project_id}",
            "projectName": project.name if project else mapping.label,
        }
    return lookup


def _archived_conversation_item(
    raw_item: Any,
    *,
    device_id: str,
    device_name: str,
    device_address: str,
    source: str,
    project_lookup: dict[tuple[str, str], dict[str, Any]],
) -> Optional[ArchivedConversationItem]:
    if not isinstance(raw_item, dict):
        return None
    local_task_id = (
        raw_item.get("taskId")
        or raw_item.get("localTaskId")
        or raw_item.get("local_task_id")
        or raw_item.get("id")
    )
    workspace_path = raw_item.get("workspacePath")
    if not isinstance(local_task_id, str) or not local_task_id.strip():
        return None
    if not isinstance(workspace_path, str) or not workspace_path.strip():
        return None

    normalized_workspace = normalize_workspace_path(workspace_path)
    project = project_lookup.get((device_id, normalized_workspace)) or {}
    project_key = str(
        project.get("projectKey")
        or _runtime_workspace_key(device_id, normalized_workspace)
    )
    project_name = str(
        project.get("projectName") or _path_basename(normalized_workspace)
    )
    runtime = raw_item.get("runtime")
    runtime_handle = raw_item.get("runtimeHandle")
    model_name = raw_item.get("modelName")
    model_provider = raw_item.get("modelProvider")
    return ArchivedConversationItem(
        id=f"{device_id}:{local_task_id.strip()}",
        taskId=local_task_id.strip(),
        threadId=raw_item.get("threadId"),
        title=str(raw_item.get("title") or local_task_id).strip(),
        modelName=model_name if isinstance(model_name, str) else None,
        modelProvider=model_provider if isinstance(model_provider, str) else None,
        projectId=project.get("projectId"),
        projectKey=project_key,
        projectName=project_name,
        workspacePath=normalized_workspace,
        workspaceKind=raw_item.get("workspaceKind") or "workspace",
        deviceId=device_id,
        deviceName=device_name,
        deviceAddress=device_address,
        source=source if source == "local" else "cloud",
        runtime=runtime if runtime in {"codex", "claude_code", "acp"} else None,
        runtimeHandle=runtime_handle if isinstance(runtime_handle, dict) else None,
        createdAt=_normalized_runtime_timestamp(raw_item.get("createdAt")),
        updatedAt=_normalized_runtime_timestamp(raw_item.get("updatedAt")),
    )


def _include_archived_item(
    item: ArchivedConversationItem,
    request: ArchivedConversationsListRequest,
) -> bool:
    if request.source != "all" and item.source != request.source:
        return False
    if request.project_id is not None and item.project_id != request.project_id:
        return False
    if request.runtime_project_key and item.project_key != request.runtime_project_key:
        return False
    if (
        request.search
        and request.search.strip().lower()
        not in " ".join(
            [
                item.title,
                item.project_name or "",
                item.workspace_path,
                item.task_id,
            ]
        ).lower()
    ):
        return False
    return True


def _sort_archived_items(
    items: list[ArchivedConversationItem],
    sort_key: str,
) -> list[ArchivedConversationItem]:
    if sort_key == "alphabetical":
        return sorted(items, key=lambda item: item.title.lower())
    if sort_key == "created":
        return sorted(
            items,
            key=lambda item: _timestamp_from_iso(item.created_at),
            reverse=True,
        )
    return sorted(
        items,
        key=lambda item: _timestamp_from_iso(item.updated_at or item.created_at),
        reverse=True,
    )


def _archived_project_groups(
    items: list[ArchivedConversationItem],
) -> list[ArchivedConversationProjectGroup]:
    grouped: dict[tuple[Optional[int], Optional[str], str], int] = {}
    for item in items:
        key = (
            item.project_id,
            item.project_key,
            item.project_name or _path_basename(item.workspace_path),
        )
        grouped[key] = grouped.get(key, 0) + 1
    return [
        ArchivedConversationProjectGroup(
            projectId=project_id,
            projectKey=project_key,
            projectName=project_name,
            count=count,
        )
        for (project_id, project_key, project_name), count in sorted(
            grouped.items(),
            key=lambda item: item[0][2].lower(),
        )
    ]


async def _archive_runtime_addresses(
    *,
    db: Session,
    user_id: int,
    addresses: list[RuntimeTaskAddress],
) -> RuntimeArchivedConversationBulkResponse:
    results: list[dict[str, Any]] = []
    accepted_count = 0
    for address in addresses:
        response = await archive_runtime_task(
            db=db,
            user_id=user_id,
            address=address,
        )
        payload = response.model_dump(by_alias=True, exclude_none=True)
        if response.accepted:
            accepted_count += 1
        results.append(payload)
    return RuntimeArchivedConversationBulkResponse(
        accepted=True,
        requestedCount=len(addresses),
        acceptedCount=accepted_count,
        results=results,
    )


def _active_runtime_addresses(
    runtime_work: RuntimeWorkListResponse,
    *,
    project_id: Optional[int] = None,
    runtime_project_key: Optional[str] = None,
) -> list[RuntimeTaskAddress]:
    addresses: list[RuntimeTaskAddress] = []
    include_chats = project_id is None and runtime_project_key is None
    for project_work in runtime_work.projects:
        if not _runtime_project_matches(
            project_work,
            project_id=project_id,
            runtime_project_key=runtime_project_key,
        ):
            continue
        addresses.extend(_workspace_task_addresses(project_work.device_workspaces))
    if include_chats:
        addresses.extend(_workspace_task_addresses(runtime_work.chats))
    return addresses


def _runtime_project_matches(
    project_work: RuntimeProjectWork,
    *,
    project_id: Optional[int],
    runtime_project_key: Optional[str],
) -> bool:
    if project_id is not None and project_work.project.id != project_id:
        return False
    if runtime_project_key and project_work.project.key != runtime_project_key:
        return False
    return True


def _workspace_task_addresses(
    workspaces: list[RuntimeDeviceWorkspace],
) -> list[RuntimeTaskAddress]:
    addresses: list[RuntimeTaskAddress] = []
    for workspace in workspaces:
        for task in workspace.local_tasks:
            if task.status == "archived":
                continue
            addresses.append(
                RuntimeTaskAddress(
                    deviceId=workspace.device_id,
                    workspacePath=workspace.workspace_path,
                    localTaskId=task.local_task_id,
                )
            )
    return addresses


async def _call_archived_conversation_rpc(
    *,
    user_id: int,
    address: RuntimeTaskAddress,
    method: str,
) -> dict[str, Any]:
    try:
        return await runtime_rpc_service.call(
            user_id=user_id,
            device_id=address.device_id,
            method=method,
            payload=_runtime_task_address_payload(address),
            timeout_seconds=RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc


def _runtime_device_order(devices: list[dict[str, Any]]) -> dict[str, int]:
    ordered_devices = sorted(
        enumerate(devices),
        key=lambda item: (_runtime_device_type_rank(item[1]), item[0]),
    )
    return {
        str(device.get("device_id") or ""): index
        for index, (_original_index, device) in enumerate(ordered_devices)
        if str(device.get("device_id") or "")
    }


def _runtime_device_type_rank(device: dict[str, Any]) -> int:
    return 0 if _device_type(device) == "local" else 1


def _runtime_workspace_order_key(
    item: tuple[RuntimeWorkspaceListingKey, RuntimeWorkspaceListing],
    device_order: dict[str, int],
) -> tuple[int, int, str]:
    (device_id, workspace_path, _), listing = item
    return (
        device_order.get(device_id, len(device_order)),
        listing.order_index,
        workspace_path.lower(),
    )


def _parse_optional_timestamp(value: Optional[str]) -> float:
    if not value:
        return 0.0
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _runtime_search_items_from_result(
    *,
    result: dict[str, Any],
    device: dict[str, Any],
    device_id: str,
    project_id: Optional[int],
) -> list[RuntimeWorkSearchItem]:
    raw_items = result.get("items", [])
    if not isinstance(raw_items, list):
        return []

    items: list[RuntimeWorkSearchItem] = []
    for raw_item in raw_items:
        if not isinstance(raw_item, dict):
            continue
        workspace_path = str(raw_item.get("workspacePath") or "").strip()
        local_task_id = str(raw_item.get("taskId") or "").strip()
        if not workspace_path or not local_task_id:
            continue
        project = _runtime_search_project_ref(
            device_id,
            workspace_path,
            _runtime_project_key(raw_item),
            raw_item.get("projectName"),
        )
        if project_id is not None and (project is None or project.id != project_id):
            continue
        items.append(
            RuntimeWorkSearchItem(
                address=RuntimeTaskAddress(
                    deviceId=device_id,
                    workspacePath=workspace_path,
                    localTaskId=local_task_id,
                ),
                runtime=raw_item.get("runtime") or "codex",
                title=str(raw_item.get("title") or local_task_id),
                snippet=str(raw_item.get("snippet") or ""),
                matchStart=int(raw_item.get("matchStart") or 0),
                matchEnd=int(raw_item.get("matchEnd") or 0),
                messageId=str(raw_item.get("messageId") or ""),
                messageRole=str(raw_item.get("messageRole") or ""),
                messageCreatedAt=raw_item.get("messageCreatedAt"),
                updatedAt=raw_item.get("updatedAt"),
                deviceName=_device_name(device, device_id),
                workspacePath=workspace_path,
                project=project,
            )
        )
    return items


def _runtime_search_project_ref(
    device_id: str,
    workspace_path: str,
    owner_project_key: Optional[str],
    label: Optional[str],
) -> Optional[RuntimeWorkSearchProjectRef]:
    if not owner_project_key and _is_runtime_chat_workspace_path(workspace_path):
        return None
    project = _runtime_project_ref_from_workspace(
        device_id, workspace_path, label=label, owner_project_key=owner_project_key
    )
    return RuntimeWorkSearchProjectRef(
        id=_runtime_project_ui_id(project),
        name=project.name,
    )


def _runtime_project_ui_id(project: RuntimeProjectRef) -> int:
    hash_value = 0
    for char in project.key:
        hash_value = (hash_value * 31 + ord(char)) & 0xFFFFFFFF
    return (hash_value % 1_000_000_000) + 1


def _iter_runtime_workspaces(result: dict[str, Any]) -> list[dict[str, Any]]:
    raw_workspaces = result.get("workspaces", [])
    if not isinstance(raw_workspaces, list):
        return []
    normalized: list[dict[str, Any]] = []
    for item in raw_workspaces:
        if not isinstance(item, dict):
            continue
        path = item.get("workspacePath") or item.get("workspace_path")
        if not isinstance(path, str) or not path.strip():
            continue
        raw_tasks = item.get("tasks")
        if not isinstance(raw_tasks, list):
            logger.warning(
                "[RuntimeWork] Runtime workspace missing tasks: workspace_path=%s keys=%s",
                path,
                sorted(item.keys()),
            )
            continue
        normalized.append(
            {
                "workspacePath": path,
                "tasks": raw_tasks,
                "workspaceKind": item.get("workspaceKind")
                or item.get("workspace_kind"),
                "projectKey": _runtime_project_key(item),
                "label": _runtime_workspace_label(item),
                "workspaceSource": _runtime_workspace_source(item),
                "remoteHostId": _runtime_workspace_remote_host_id(item),
            }
        )
    return normalized


def _runtime_project_key(item: dict[str, Any]) -> Optional[str]:
    key = item.get("projectKey")
    return key.strip() if isinstance(key, str) and key.strip() else None


def _runtime_workspace_label(workspace: dict[str, Any]) -> Optional[str]:
    label = workspace.get("label")
    return label.strip() if isinstance(label, str) and label.strip() else None


def _runtime_workspace_source(workspace: dict[str, Any]) -> Optional[str]:
    source = workspace.get("workspaceSource") or workspace.get("workspace_source")
    if not isinstance(source, str):
        return None
    normalized = source.strip().lower()
    return normalized if normalized in {"local", "remote"} else None


def _runtime_workspace_remote_host_id(workspace: dict[str, Any]) -> Optional[str]:
    host_id = workspace.get("remoteHostId") or workspace.get("remote_host_id")
    return host_id.strip() if isinstance(host_id, str) and host_id.strip() else None


def _parse_runtime_worktree_path(path: str) -> Optional[RuntimeWorktreePath]:
    parts = [part for part in normalize_workspace_path(path).split("/") if part]
    for index, part in enumerate(parts):
        if part != WORKTREE_ROOT_DIR:
            continue
        if index + 2 >= len(parts):
            continue
        worktree_id = parts[index + 1]
        project_dir_name = parts[index + 2]
        if RUNTIME_WORKTREE_ID_PATTERN.fullmatch(worktree_id):
            return RuntimeWorktreePath(
                worktree_id=worktree_id,
                project_dir_name=project_dir_name,
            )
    return None


def _runtime_workspace_kind_fields(workspace_path: str) -> dict[str, Optional[str]]:
    if _is_runtime_chat_workspace_path(workspace_path):
        return {"workspaceKind": "chat", "worktreeId": None}
    worktree = _parse_runtime_worktree_path(workspace_path)
    if not worktree:
        return {"workspaceKind": "workspace", "worktreeId": None}
    return {"workspaceKind": "worktree", "worktreeId": worktree.worktree_id}


def _runtime_task_kind_fields(
    task: dict[str, Any],
    workspace_path: str,
) -> dict[str, Optional[str]]:
    workspace_kind = task.get("workspaceKind") or task.get("workspace_kind")
    if workspace_kind in {"workspace", "worktree", "chat"}:
        worktree_id = task.get("worktreeId") or task.get("worktree_id")
        return {
            "workspaceKind": workspace_kind,
            "worktreeId": (
                str(worktree_id).strip()
                if workspace_kind == "worktree"
                and isinstance(worktree_id, str)
                and worktree_id.strip()
                else None
            ),
        }
    return _runtime_workspace_kind_fields(workspace_path)


def _runtime_workspace_kind_fields_from_tasks(
    workspace_path: str,
    local_tasks: list[LocalTaskSummary],
    workspace_kind: Optional[str],
) -> dict[str, Optional[str]]:
    if workspace_kind == "workspace":
        return {"workspaceKind": "workspace", "worktreeId": None}
    if workspace_kind == "chat" or any(
        task.workspace_kind == "chat" for task in local_tasks
    ):
        return {"workspaceKind": "chat", "worktreeId": None}
    worktree_task = next(
        (task for task in local_tasks if task.workspace_kind == "worktree"),
        None,
    )
    if worktree_task:
        return {
            "workspaceKind": "worktree",
            "worktreeId": worktree_task.worktree_id,
        }
    return _runtime_workspace_kind_fields(workspace_path)


def _is_runtime_chat_workspace_path(path: str) -> bool:
    parts = [part for part in normalize_workspace_path(path).split("/") if part]
    for index, part in enumerate(parts):
        if part != EXECUTOR_WORKSPACE_DIR or index + 1 >= len(parts):
            continue
        if parts[index + 1] != CHAT_WORKSPACE_DIR:
            continue
        previous = parts[index - 1] if index > 0 else ""
        if previous in EXECUTOR_ROOT_DIR_NAMES:
            return True
        if index == 0:
            return True
    return (
        len(parts) >= 2
        and parts[0] == EXECUTOR_WORKSPACE_DIR
        and parts[1] == CHAT_WORKSPACE_DIR
    )


def _path_basename(path: str) -> str:
    parts = [part for part in normalize_workspace_path(path).split("/") if part]
    return parts[-1] if parts else ""


def _runtime_project_ref_from_workspace(
    device_id: str,
    workspace_path: str,
    *,
    label: Optional[str] = None,
    owner_project_key: Optional[str] = None,
) -> RuntimeProjectRef:
    normalized_path = normalize_workspace_path(workspace_path)
    display_name = (
        label.strip()
        if isinstance(label, str) and label.strip()
        else _path_basename(normalized_path) or normalized_path
    )
    return RuntimeProjectRef(
        key=(
            f"{device_id}:project:{owner_project_key}"
            if owner_project_key
            else _runtime_workspace_key(device_id, normalized_path)
        ),
        name=display_name,
        description=normalized_path,
        color=None,
        ownerProjectKey=owner_project_key,
    )


def _runtime_workspace_key(device_id: str, workspace_path: str) -> str:
    return f"{device_id}:{normalize_workspace_path(workspace_path)}"


def _device_name(device: Optional[dict[str, Any]], fallback: str) -> str:
    if not device:
        return fallback
    name = device.get("name")
    return str(name) if name else fallback


def _archived_device_source(device: Optional[dict[str, Any]]) -> str:
    return "local" if _device_type(device) == "local" else "cloud"


def _device_type(device: Optional[dict[str, Any]]) -> str:
    if not device:
        return ""
    raw_type = (
        device.get("device_type")
        or device.get("deviceType")
        or device.get("type")
        or ""
    )
    if hasattr(raw_type, "value"):
        raw_type = raw_type.value
    normalized = str(raw_type).strip().lower()
    return "local" if normalized == "app" else normalized


def _device_address(device: Optional[dict[str, Any]], fallback: str) -> str:
    if not device:
        return fallback

    for key in (
        "runtime_transfer_host",
        "runtimeTransferHost",
        "client_ip",
        "clientIp",
        "ip",
        "ip_address",
        "ipAddress",
        "private_ip",
        "privateIp",
        "public_ip",
        "publicIp",
        "host",
        "hostname",
    ):
        value = _string_value(device.get(key))
        if value:
            return value

    for config_key in ("remote_config", "remoteConfig", "cloud_config", "cloudConfig"):
        config = device.get(config_key)
        if not isinstance(config, dict):
            continue
        for key in (
            "ip",
            "ipAddress",
            "host",
            "hostname",
            "deviceId",
            "deviceName",
        ):
            value = _string_value(config.get(key))
            if value:
                return value

    return _string_value(device.get("device_id")) or fallback


def _device_status(device: Optional[dict[str, Any]]) -> str:
    if not device:
        return "unavailable"
    status_value = device.get("status")
    return str(status_value) if status_value else "offline"


def _timestamp_from_iso(value: Optional[str]) -> float:
    if not value:
        return 0.0
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _normalized_runtime_timestamp(value: Any) -> Optional[str]:
    if isinstance(value, str):
        normalized = value.strip()
        return normalized or None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None

    timestamp = float(value)
    if abs(timestamp) >= 10_000_000_000:
        timestamp /= 1000
    try:
        return (
            datetime.fromtimestamp(timestamp, tz=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )
    except (OSError, OverflowError, ValueError):
        return None


def _normalized_address(address: RuntimeTaskAddress) -> RuntimeTaskAddress:
    workspace_path = (
        normalize_workspace_path(address.workspace_path)
        if address.workspace_path
        else None
    )
    team_id = _runtime_address_team_id(address)
    return RuntimeTaskAddress(
        deviceId=address.device_id,
        workspacePath=workspace_path,
        localTaskId=address.local_task_id.strip(),
        runtimeHandle={"wegentTeam": {"id": team_id}} if team_id is not None else None,
    )


def canonical_runtime_event_address(
    db: Session,
    *,
    user_id: int,
    address: RuntimeTaskAddress,
) -> RuntimeTaskAddress:
    """Return the task address identity emitted by the owning Runtime socket."""

    normalized = _normalized_address(address)
    identity = resolve_runtime_route_identity(
        db,
        user_id=user_id,
        submitted_device_id=normalized.device_id,
    )
    if identity is None:
        return normalized
    event_device_id = (
        identity.runtime_device_id
        if identity.device_type == DeviceType.APP
        else identity.logical_device_id
    )
    return normalized.model_copy(update={"device_id": event_device_id})


def _runtime_task_address_payload(address: RuntimeTaskAddress) -> dict[str, Any]:
    return address.model_dump(by_alias=True, exclude_none=True)


def _resolve_runtime_session_read(
    db: Session, user_id: int, request: RuntimeSessionReadRequest
) -> tuple[int, RuntimeTaskAddress]:
    if getattr(request, "project_session", None) is not None:
        from app.services.project_chat.session_access import (
            resolve_owned_project_transcript,
        )

        return resolve_owned_project_transcript(db, user_id, request)
    address = _normalized_address(request)
    _ensure_owned_device(db, user_id, address.device_id)
    _touch_workspace_mapping(db, user_id, address)
    return user_id, address


def _runtime_transcript_search_payload(
    request: RuntimeTranscriptSearchRequest, address: RuntimeTaskAddress
) -> dict[str, Any]:
    payload = _runtime_task_address_payload(address)
    payload["query"] = request.query
    if request.limit is not None:
        payload["limit"] = request.limit
    return payload


def _runtime_transcript_payload(
    request: RuntimeTranscriptRequest,
    normalized_address: RuntimeTaskAddress,
) -> dict[str, Any]:
    payload = _runtime_task_address_payload(normalized_address)
    limit = getattr(request, "limit", None)
    before_cursor = getattr(request, "before_cursor", None)
    after_cursor = getattr(request, "after_cursor", None)
    include_full_content = getattr(request, "include_full_content", False)
    conversation_context_only = getattr(
        request,
        "conversation_context_only",
        False,
    )
    if limit is not None:
        payload["limit"] = limit
    if before_cursor:
        payload["beforeCursor"] = before_cursor
    if after_cursor:
        payload["afterCursor"] = after_cursor
    if include_full_content:
        payload["includeFullContent"] = True
    if conversation_context_only:
        payload["conversationContextOnly"] = True
    for name, alias in (
        ("refresh", "refresh"),
        ("navigation_only", "navigationOnly"),
        ("interaction_history_only", "interactionHistoryOnly"),
        ("reconcile_client_user_message_ids", "reconcileClientUserMessageIds"),
        ("transcript_protocol_version", "transcriptProtocolVersion"),
    ):
        value = getattr(request, name, None)
        if value is not None:
            payload[alias] = value
    transfer = getattr(request, "transcript_transfer", None)
    if transfer is not None:
        payload["transcriptTransfer"] = transfer.model_dump(by_alias=True)
    return payload


def _runtime_message_count(result: dict[str, Any], key: str) -> int | None:
    messages = result.get("messages")
    if not isinstance(messages, list):
        return None
    snake_key = "file_changes" if key == "fileChanges" else "subtask_id"
    return sum(
        1
        for message in messages
        if isinstance(message, dict)
        and (message.get(key) is not None or message.get(snake_key) is not None)
    )


def _runtime_file_changes_with_status(
    summary: TurnFileChangesSummary,
    status_value: str,
) -> dict[str, Any]:
    updated = summary.model_dump(mode="json")
    updated["status"] = status_value
    if status_value == "reverted":
        updated["reverted_at"] = datetime.now(timezone.utc).isoformat()
    return updated


def _runtime_file_changes_summary_payload(value: dict[str, Any]) -> dict[str, Any]:
    return {
        key: item for key, item in value.items() if key not in {"diff", "revertible"}
    }


def _project_runtime_target(
    project: Project,
    *,
    strict: bool = False,
) -> Optional[RuntimeTaskTarget]:
    config = _parse_project_config(project, strict=strict)
    if not config or not config.is_workspace or not config.execution:
        return None
    if config.execution.targetType != "local" or not config.execution.deviceId:
        if strict:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Project is not configured for local runtime execution",
            )
        return None

    workspace_source = "local_path"
    workspace_path: Optional[str]
    if config.workspace:
        workspace_source = config.workspace.source
        if config.workspace.source == "git":
            checkout_path = config.workspace.checkoutPath
            workspace_path = (
                checkout_path
                if checkout_path and posixpath.isabs(checkout_path)
                else f"projects/{checkout_path}" if checkout_path else None
            )
        else:
            workspace_path = config.workspace.localPath
    else:
        workspace_path = f"project{project.id}"

    if not workspace_path:
        if strict:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Project workspace path is not configured",
            )
        return None

    return RuntimeTaskTarget(
        device_id=config.execution.deviceId,
        workspace_path=normalize_workspace_path(workspace_path),
        project=project,
        workspace_source=workspace_source,
    )


def _parse_project_config(
    project: Project,
    *,
    strict: bool,
) -> Optional[ProjectConfig]:
    try:
        return ProjectConfig.model_validate(project.config or {})
    except Exception as exc:
        if strict:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid project runtime config: {exc}",
            )
        return None


def _device_workspace_runtime_target(
    *,
    db: Session,
    user_id: int,
    project: Project,
    device_workspace_id: int,
) -> RuntimeTaskTarget:
    mapping = get_device_workspace_kind_by_id(
        db=db,
        user_id=user_id,
        workspace_id=device_workspace_id,
    )
    if mapping is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Device workspace not found",
        )
    if mapping.project_id != project.id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Device workspace does not belong to project",
        )

    workspace_source = "local_path"
    config = _parse_project_config(project, strict=False)
    if config and config.workspace:
        workspace_source = config.workspace.source

    return RuntimeTaskTarget(
        device_id=mapping.device_id,
        workspace_path=normalize_workspace_path(mapping.workspace_path),
        project=project,
        workspace_source=workspace_source,
    )


def _resolve_runtime_task_target(
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
) -> RuntimeTaskTarget:
    if request.project_id is not None:
        project = _get_active_project(
            db,
            user_id,
            request.project_id,
            CLIENT_ORIGIN_WEWORK,
        )
        if request.device_workspace_id is not None:
            target = _device_workspace_runtime_target(
                db=db,
                user_id=user_id,
                project=project,
                device_workspace_id=request.device_workspace_id,
            )
            return _validate_requested_target_device(target, request)
        target = _project_runtime_target(project, strict=True)
        if target:
            return _validate_requested_target_device(
                _apply_requested_workspace_source(target, request),
                request,
            )

    if request.device_id and request.workspace_path:
        return _apply_requested_workspace_source(
            RuntimeTaskTarget(
                device_id=request.device_id.strip(),
                workspace_path=normalize_workspace_path(request.workspace_path),
                project=None,
                workspace_source="local_path",
            ),
            request,
        )

    if request.device_id and (
        request.standalone_chat_workspace
        or request.workspace_source_task
        or request.runtime_project_key
        or isinstance((request.execution or {}).get("environment"), dict)
    ):
        requested_workspace = _request_execution_workspace(request)
        return RuntimeTaskTarget(
            device_id=request.device_id.strip(),
            workspace_path="",
            project=None,
            workspace_source=(
                "git_worktree"
                if requested_workspace.get("source") == "git_worktree"
                else "local_path"
            ),
        )

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail=(
            "projectId + deviceWorkspaceId, deviceId + runtimeProjectKey, "
            "or deviceId + workspacePath is required"
        ),
    )


def _validate_requested_target_device(
    target: RuntimeTaskTarget,
    request: RuntimeTaskCreateRequest,
) -> RuntimeTaskTarget:
    requested_device_id = (request.device_id or "").strip()
    if requested_device_id and target.device_id != requested_device_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Workspace binding does not belong to the requested device",
        )
    return target


def _runtime_task_title(request: RuntimeTaskCreateRequest) -> str:
    title = (request.title or "").strip()
    if title:
        return title
    first_line = (
        request.message.strip().splitlines()[0] if request.message.strip() else ""
    )
    return first_line[:80] or "Untitled runtime task"


@contextmanager
def _shared_runtime_agent(
    db: Session, user_id: int, request: RuntimeTaskCreateRequest
) -> Iterator[Kind | None]:
    """Check the live use grant without granting general Team or Bot access."""
    if request.wegent_team_id is None or not _personal_runtime_origin(request):
        yield None
        return
    from app.services.share import team_share_service
    from app.services.workspaces.agent_access import has_collaboration_agent_grant

    with team_share_service.execution_team_lookup(db, request.wegent_team_id) as team:
        if team is not None and has_collaboration_agent_grant(db, team, user_id):
            yield team
        else:
            yield None


def _build_runtime_execution_request(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    target: RuntimeTaskTarget,
    shared_agent: Kind | None = None,
    allow_personal_runtime_control: bool = False,
):
    """Compile a Wework task intent under its original execution scope."""
    authorize_execution_origin(db, user_id, request.origin, request.cloud_project_id)
    if request.wegent_team_id is not None and shared_agent is None:
        return _build_team_runtime_execution_request(
            db=db,
            user_id=user_id,
            request=request,
            target=target,
            team_id=request.wegent_team_id,
        )
    return _build_direct_wework_runtime_execution_request(
        db=db,
        user_id=user_id,
        request=request,
        target=target,
        shared_agent=shared_agent,
        allow_personal_runtime_control=allow_personal_runtime_control,
    )


def _build_team_runtime_execution_request(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    target: RuntimeTaskTarget,
    team_id: int,
) -> ExecutionRequest:
    """Build a canonical Team execution request without persistent Task rows."""

    from app.services.execution import TaskRequestBuilder
    from app.services.project_automation_domain import runnable_wegent_team

    user = _get_user(db, user_id)
    team = runnable_wegent_team(
        db, user_id, team_id, project_id=request.cloud_project_id
    )
    task_id, subtask_id = _runtime_execution_ids()
    title = _runtime_task_title(request)
    message = request.message
    task = _transient_runtime_team_task(
        task_id=task_id,
        user_id=user.id,
        project_id=target.project.id if target.project else 0,
        title=title,
        message=message,
        team=team,
        target=target,
    )
    subtask = build_transient_assistant_subtask(
        subtask_id=subtask_id,
        user_id=user.id,
        task_id=task_id,
        team_id=team.id,
        title=f"{title} - Assistant",
        prompt=message,
        message_id=1,
    )
    model_config, model_name, force_override = _runtime_model_override(
        db, user_id, request
    )
    execution_request = TaskRequestBuilder(db).build(
        subtask=subtask,
        task=task,
        user=user,
        team=team,
        message=message,
        new_session=getattr(request, "new_session", True),
        preload_skills=list(request.additional_skills),
        attachments=_runtime_create_attachment_payloads(db, user_id, request),
        runtime_model_config=request.runtime_model_config or model_config,
        override_model_name=model_name,
        force_override=force_override,
        **(
            {"include_runner_policies": True}
            if (request.origin or {}).get("type") == "project_coordinator"
            else {}
        ),
    )
    _apply_runtime_task_target(execution_request, target)
    _apply_runtime_create_request(execution_request, request)
    return execution_request


def _transient_runtime_team_task(
    *,
    task_id: int,
    user_id: int,
    project_id: int,
    title: str,
    message: str,
    team: Any,
    target: RuntimeTaskTarget,
) -> TaskResource:
    """Build the transient Task consumed by TaskRequestBuilder."""

    name = f"wework-runtime-{task_id}"
    workspace: dict[str, Any] = {"source": target.workspace_source}
    if target.workspace_path:
        workspace["path"] = target.workspace_path
    payload = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Task",
        "metadata": {
            "name": name,
            "namespace": "default",
            "labels": {"taskType": "code"},
        },
        "spec": {
            "title": title,
            "prompt": message,
            "teamRef": {
                "name": team.name,
                "namespace": team.namespace,
                "user_id": team.user_id,
            },
            "workspaceRef": {
                "name": name,
                "namespace": "default",
            },
            "device_id": target.device_id,
            "execution": {"workspace": workspace},
        },
    }
    return build_transient_task(
        task_id=task_id,
        user_id=user_id,
        name=name,
        namespace="default",
        project_id=project_id,
        client_origin=CLIENT_ORIGIN_WEWORK,
        payload=payload,
    )


def _build_direct_wework_runtime_execution_request(
    *,
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    target: RuntimeTaskTarget,
    shared_agent: Kind | None,
    allow_personal_runtime_control: bool,
) -> ExecutionRequest:
    """Build a Wework execution with the current user's identity and resources."""

    from app.services.auth import create_skill_identity_token, create_task_token

    if shared_agent is not None:
        from app.services.execution.collaboration_agent import personal_agent_intent

        request = personal_agent_intent(db, user_id, shared_agent, request)
    user = _get_user(db, user_id)
    generated_task_id, subtask_id = _runtime_execution_ids()
    task_id = request.local_task_id or str(generated_task_id)
    title = _runtime_task_title(request)
    runtime_model_config, _, _ = _runtime_model_override(
        db, user_id, request, shared_agent=shared_agent is not None
    )
    model_config = dict(request.runtime_model_config or runtime_model_config or {})
    first_bot = request.bot[0] if request.bot else {}
    origin = request.origin if isinstance(request.origin, dict) else {}
    group_execution = _project_group_execution(request)
    auth_token = create_task_token(
        project_group_execution=group_execution,
        personal_runtime_control=(
            allow_personal_runtime_control and _unbound_personal_turn(request)
        ),
        task_id=0,
        subtask_id=0,
        user_id=user.id,
        user_name=user.user_name,
        dispatch_id=str(origin.get("dispatchId") or origin.get("dispatch_id") or "")
        or None,
        dispatch_role=str(
            origin.get("dispatchRole") or origin.get("dispatch_role") or ""
        )
        or None,
        manager_agent_id=str(
            origin.get("managerAgentId") or origin.get("manager_agent_id") or ""
        )
        or None,
    )
    execution_request = ExecutionRequest(
        task_id=task_id,
        subtask_id=subtask_id,
        team_id=shared_agent.id if shared_agent else 0,
        team_name=shared_agent.name if shared_agent else "Wework",
        team_namespace=shared_agent.namespace if shared_agent else "default",
        task_title=title,
        subtask_title=f"{title} - Assistant",
        user={
            "id": user.id,
            "name": user.user_name,
            "user_name": user.user_name,
            "email": user.email,
        },
        user_id=user.id,
        user_name=user.user_name,
        bot=list(request.bot),
        bot_name=str(first_bot.get("name") or ""),
        bot_namespace=str(
            first_bot.get("namespace") or first_bot.get("bot_namespace") or "wework"
        ),
        model_config=model_config,
        system_prompt=(request.project_instructions or "").strip(),
        prompt=request.message,
        enable_tools=True,
        enable_web_search=False,
        enable_deep_thinking=False,
        new_session=bool(getattr(request, "new_session", True)),
        collaboration_model=(
            shared_agent.json["spec"]["collaborationModel"]
            if shared_agent
            else "single"
        ),
        mode="code",
        task_mode="code",
        mcp_servers=[],
        preload_skills=list(request.additional_skills),
        attachments=[],
        auth_token=auth_token,
        backend_url=settings.BACKEND_INTERNAL_URL,
        task_data={"project_group_execution": True} if group_execution else None,
        skill_identity_token=(
            None
            if group_execution
            else create_skill_identity_token(
                user_id=user.id,
                user_name=user.user_name,
                runtime_type="executor",
                runtime_name=f"wework-runtime-{task_id}",
            )
        ),
        runtime_permission_profile=(None if shared_agent else ":danger-full-access"),
    )
    _apply_runtime_task_target(execution_request, target)
    _apply_runtime_create_request(execution_request, request)
    execution_request.attachments = _runtime_create_attachment_payloads(
        db,
        user_id,
        request,
    )
    if request.model_options:
        _apply_runtime_model_options(
            db,
            execution_request,
            user,
            _runtime_execution_payload(request),
        )
    return execution_request


def _apply_runtime_create_request(
    execution_request: Any,
    request: RuntimeTaskCreateRequest,
) -> None:
    """Apply canonical composer fields that are independent of CRD resolution."""

    if request.local_task_id:
        execution_request.task_id = request.local_task_id
    if request.bot:
        execution_request.bot = request.bot
        first_bot = request.bot[0] if request.bot else {}
        execution_request.bot_name = str(first_bot.get("name") or "")
        execution_request.bot_namespace = str(
            first_bot.get("namespace") or first_bot.get("bot_namespace") or "wework"
        )
    if request.runtime_model_config is not None:
        execution_request.model_config = dict(request.runtime_model_config)
    if request.project_instructions is not None:
        execution_request.system_prompt = request.project_instructions.strip()
    if request.standalone_chat_workspace is not None:
        execution_request.standalone_chat_workspace = request.standalone_chat_workspace
    execution_request.runtime_project_key = request.runtime_project_key
    execution_request.runtime_project_name = request.runtime_project_name
    execution_request.runtime_workspace_roots = list(request.runtime_workspace_roots)
    requested_plugin_ids = [
        str(plugin["id"]).strip()
        for plugin in request.project_plugins
        if plugin.get("id") is not None and str(plugin["id"]).strip()
    ]
    execution_request.project_plugin_ids = list(
        dict.fromkeys(
            [
                *getattr(execution_request, "project_plugin_ids", []),
                *requested_plugin_ids,
            ]
        )
    )
    execution_request.runtime_executable_path = request.runtime_executable_path
    execution_request.claude_permission_mode = request.runtime_permission_mode
    execution_request.client_user_message_id = request.client_user_message_id
    execution_request.cloud_project_id = (
        str(request.cloud_project_id) if request.cloud_project_id is not None else None
    )
    execution_request.prompt = _runtime_message(request, execution_request)
    execution_request.additional_context = request.additional_context or {}
    execution_request.origin = request.origin
    if request.attachments:
        execution_request.attachments = list(request.attachments)
    if request.ephemeral is not None:
        execution_request.ephemeral = request.ephemeral


def _runtime_execution_runtime(
    request: RuntimeTaskCreateRequest, execution_request: Any
) -> str:
    if request.runtime == "acp":
        return "acp"
    bots = getattr(execution_request, "bot", [])
    if request.wegent_team_id is not None and bots:
        return {"Codex": "codex", "ClaudeCode": "claude_code"}.get(
            bots[0].get("shell_type"), request.runtime
        )
    return request.runtime


def _runtime_provider_instance(request: RuntimeTaskCreateRequest) -> str | None:
    if request.runtime != "acp":
        return request.provider_instance_id
    option = request.model_options.get("providerInstanceId")
    if request.provider_instance_id is not None and option not in (
        None,
        request.provider_instance_id,
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Conflicting ACP provider instance selections",
        )
    instance_id = request.provider_instance_id or option
    if (
        not isinstance(instance_id, str)
        or re.fullmatch(r"[a-zA-Z0-9-]{1,64}", instance_id) is None
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="ACP provider instance is required",
        )
    return instance_id


def _runtime_message(request: RuntimeTaskCreateRequest, execution_request: Any) -> str:
    runtime = _runtime_execution_runtime(request, execution_request)
    if runtime in ("claude", "claudecode", "claude_code"):
        return _claude_message_with_application_context(
            request.message, request.additional_context
        )
    return request.message


def _claude_message_with_application_context(
    message: str, context: Optional[dict[str, dict[str, Any]]]
) -> str:
    entries: list[str] = []
    for name, entry in (context or {}).items():
        if entry.get("kind") != "application":
            continue
        value = entry.get("value")
        if isinstance(value, str) and value.strip():
            entries.append(f"[{name}]\n{value.strip()}")
    if "cloud://projects" in message and "projectSpaceCapability" not in (
        context or {}
    ):
        entries.append(
            "[projectSpaceCapability]\n"
            "Use wework_space as the only interface for WeWork project spaces, "
            "board items, files, attachments, and deliveries.\n"
            "Storage and task providers are internal implementation details.\n"
            "Do not use git commands or call GitHub, GitLab, or object-storage "
            "APIs to inspect or modify project-space data.\n"
            "Use list_spaces to discover spaces, get_board_item for item details, "
            "and read_item_attachment for attachment contents."
        )
    if not entries:
        return message
    context_text = "\n\n".join(entries)
    return f"<application_context>\n{context_text}\n</application_context>\n\n{message}"


def _runtime_execution_ids() -> tuple[int, int]:
    base_id = 10_000_000_000_000 + (uuid4().int % 8_000_000_000_000)
    return base_id, base_id + 1


def _runtime_execution_payload(
    request: RuntimeTaskCreateRequest,
) -> SimpleNamespace:
    return SimpleNamespace(
        model_options=request.model_options,
        additional_skills=request.additional_skills,
        client_origin=CLIENT_ORIGIN_WEWORK,
    )


def _apply_requested_workspace_source(
    target: RuntimeTaskTarget,
    request: RuntimeTaskCreateRequest,
) -> RuntimeTaskTarget:
    workspace = _request_execution_workspace(request)
    source = workspace.get("source") if workspace else None
    if source == "git_worktree":
        return replace(target, workspace_source="git_worktree")
    return target


def _runtime_workspace_spec(
    request: RuntimeTaskCreateRequest,
    target: RuntimeTaskTarget,
) -> dict[str, Any]:
    workspace_spec: dict[str, Any] = {
        "source": target.workspace_source,
    }
    if target.workspace_path:
        workspace_spec["path"] = target.workspace_path
    requested_workspace = _request_execution_workspace(request)
    if requested_workspace:
        branch = requested_workspace.get("branch")
        if isinstance(branch, str) and branch.strip():
            workspace_spec["branch"] = branch.strip()
    return workspace_spec


def _request_execution_workspace(
    request: RuntimeTaskCreateRequest,
) -> dict[str, Any]:
    execution = request.execution
    if not isinstance(execution, dict):
        return {}
    workspace = execution.get("workspace")
    return workspace if isinstance(workspace, dict) else {}


def _project_group_execution(request: RuntimeTaskCreateRequest) -> bool:
    origin = request.origin or {}
    parent = str(origin.get("collaboration_dispatch_execution_id") or "")
    return origin.get("dispatch_kind") == "collaboration_group" or (
        parent.isascii() and parent.isdecimal() and int(parent) > 0
    )


def _unbound_personal_turn(request: RuntimeTaskCreateRequest) -> bool:
    return request.wegent_team_id is None and _personal_runtime_origin(request)


def _personal_runtime_origin(request: RuntimeTaskCreateRequest) -> bool:
    origin = request.origin or {}
    return (
        request.project_space is None
        and not request.cloud_project_id
        and not any(
            origin.get(field) is not None
            for field in (
                "cloudProjectId",
                "cloud_project_id",
                "projectStore",
                "project_store",
                "dispatchId",
                "dispatch_id",
                "dispatchRole",
                "dispatch_role",
                "managerAgentId",
                "manager_agent_id",
                "project_coordination",
            )
        )
        and not _project_group_execution(request)
        and origin.get("type")
        not in {
            "connection_work",
            "dingtalk_work",
            "issue_dispatch",
            "project_coordinator",
            "stand_in_coordinator",
            "stand_in_schedule",
            "stand_in_task",
        }
    )


def _runtime_model_override(
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
    *,
    shared_agent: bool = False,
) -> tuple[Optional[dict[str, Any]], Optional[str], bool]:
    if request.runtime == "acp":
        instance_id = _runtime_provider_instance(request)
        delegated_model = (
            request.model_options.get("weworkAntigravityModel")
            if instance_id == "antigravity"
            else None
        )
        if delegated_model and request.model_type in CLOUD_MODEL_TYPES:
            return _runtime_model_override_values(
                db=db,
                user_id=user_id,
                runtime="codex",
                model_id=str(delegated_model),
                model_type=request.model_type,
                model_options=request.model_options,
                project_group_execution=_project_group_execution(request),
                shared_agent=shared_agent,
            )
        if request.model_type not in (None, RUNTIME_MODEL_TYPE):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="ACP models must be selected from the target device instance",
            )
        catalog_provider = request.model_options.get("runnerModelProvider")
        if catalog_provider not in (None, instance_id):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="ACP model does not belong to the selected instance",
            )
        native_model_id = request.model_options.get("nativeModelId") or request.model_id
        if native_model_id is None:
            return None, None, False
        return (
            {"model_id": native_model_id, "model_provider": instance_id},
            None,
            False,
        )
    return _runtime_model_override_values(
        db=db,
        user_id=user_id,
        runtime=request.runtime,
        model_id=request.model_id,
        model_type=request.model_type,
        model_options=request.model_options,
        project_group_execution=_project_group_execution(request),
        shared_agent=shared_agent,
    )


def _runtime_model_override_values(
    *,
    db: Session,
    user_id: int,
    runtime: str,
    model_id: Optional[str],
    model_type: Optional[str],
    model_options: dict[str, Any],
    project_group_execution: bool = False,
    shared_agent: bool = False,
    model_binding: tuple[int, int] | None = None,
) -> tuple[Optional[dict[str, Any]], Optional[str], bool]:
    """Resolve one model selection without coupling it to a request container."""

    runner_provider = model_options.get("runnerModelProvider")
    if runner_provider:
        return (
            {"model_id": model_id, "model_provider": str(runner_provider)},
            None,
            False,
        )
    if not model_id:
        return None, None, False
    if runtime == "codex" and (
        model_type == RUNTIME_MODEL_TYPE or (shared_agent and model_type is None)
    ):
        from app.services.chat.trigger.request_preparation import (
            _build_codex_runtime_model_config,
        )

        # Native names must not load credentials from a same-named shared
        # cloud Model. Explicit cloud identities go through the gateway below.
        config = _build_codex_runtime_model_config(
            model_id,
            dict(model_options),
            db=None if shared_agent else db,
            user_id=None if shared_agent else user_id,
        )
        return config, None, False
    if runtime in {"codex", "claude_code"} and model_type in CLOUD_MODEL_TYPES:
        from app.services.chat.trigger.request_preparation import (
            _build_cloud_gateway_model_config,
        )

        namespace, resource_user_id = _runtime_cloud_model_identity(model_options)
        config = _build_cloud_gateway_model_config(
            db,
            model_name=model_id,
            creator=_get_user(db, user_id),
            model_type=model_type,
            namespace=namespace,
            resource_user_id=resource_user_id,
            project_group_execution=project_group_execution,
            model_binding=model_binding,
        )
        if config is None:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Cloud model gateway is not configured",
            )
        _apply_runtime_cloud_model_options(config, model_options)
        if runtime == "claude_code":
            config["default_headers"][
                "X-Wegent-Upstream-Header-wecode-executor"
            ] = "claude"
        return config, None, False
    if runtime == "codex" and model_type is None:
        # Centralized V1 adapter for persisted robot records created before
        # modelType/modelOptions became part of RuntimeTaskCreateRequest.
        # New producers must always send the complete model identity.
        from app.services.chat.config.model_resolver import (
            _find_model_with_namespace,
        )
        from app.services.chat.trigger.request_preparation import (
            build_wework_runtime_model_config,
        )
        from app.services.runtime_codex_model import (
            get_enabled_codex_runtime_model_spec,
        )

        model_kind, model_spec = _find_model_with_namespace(
            db,
            model_id,
            user_id,
        )
        if model_kind is None and model_spec is None:
            runtime_spec = get_enabled_codex_runtime_model_spec(
                db,
                user_id,
                model_id,
            )
            if runtime_spec is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=f"Execution model '{model_id}' is unavailable",
                )
        config = build_wework_runtime_model_config(
            db,
            model_name=model_id,
            creator=_get_user(db, user_id),
        )
        return config, None, False
    return None, model_id, True


def _materialize_initial_supervisor(
    *,
    db: Session,
    user_id: int,
    runtime: str,
    supervisor: RuntimeSupervisorCreateInput,
    shared_agent: bool = False,
) -> dict[str, Any]:
    """Resolve the supervisor model before Executor task creation."""

    payload = supervisor.model_dump(by_alias=True, exclude_none=True)
    selection = supervisor.model_selection
    if supervisor.supervisor_model_config is not None:
        return payload
    if selection.model_type != RUNTIME_MODEL_TYPE:
        return payload
    model_config, _, _ = _runtime_model_override_values(
        db=db,
        user_id=user_id,
        runtime=runtime,
        model_id=selection.model_name,
        model_type=selection.model_type,
        model_options=selection.options,
        shared_agent=shared_agent,
    )
    if model_config is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Runtime supervisor model configuration is unavailable",
        )
    payload["modelConfig"] = model_config
    return payload


def _runtime_cloud_model_identity(
    model_options: dict[str, Any],
) -> tuple[str, int]:
    namespace = _string_model_option(
        model_options,
        CLOUD_MODEL_NAMESPACE_OPTION,
    )
    raw_resource_user_id = model_options.get(CLOUD_MODEL_RESOURCE_USER_ID_OPTION)
    try:
        resource_user_id = int(raw_resource_user_id)
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cloud model identity is incomplete",
        ) from exc
    if not namespace or resource_user_id < 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cloud model identity is incomplete",
        )
    return namespace, resource_user_id


def _string_model_option(model_options: dict[str, Any], key: str) -> Optional[str]:
    value = model_options.get(key)
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def _positive_int_model_option(
    model_options: dict[str, Any],
    key: str,
) -> Optional[int]:
    value = model_options.get(key)
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _boolean_model_option(
    model_options: dict[str, Any],
    key: str,
    *,
    default: bool,
) -> bool:
    value = model_options.get(key)
    if not isinstance(value, str):
        return default
    normalized = value.strip().lower()
    if normalized == "true":
        return True
    if normalized == "false":
        return False
    return default


def _apply_runtime_cloud_model_options(
    config: dict[str, Any],
    model_options: dict[str, Any],
) -> None:
    config["wework_model_kind"] = "cloud"
    config["tool_profile"] = "function"
    config["codex_responses_compat_proxy"] = True
    config["native_tool_search"] = _boolean_model_option(
        model_options,
        CLOUD_MODEL_NATIVE_TOOL_SEARCH_OPTION,
        default=config.get("native_tool_search", False),
    )
    config["native_namespace_tools"] = _boolean_model_option(
        model_options,
        CLOUD_MODEL_NATIVE_NAMESPACE_TOOLS_OPTION,
        default=config.get("native_namespace_tools", False),
    )
    mode = config.get("codex_request_mode")
    if mode in {"standard", "passthrough"}:
        config["native_tool_search"] = mode == "passthrough"
        config["native_namespace_tools"] = mode == "passthrough"
    context_window = _positive_int_model_option(
        model_options,
        CLOUD_MODEL_CONTEXT_WINDOW_OPTION,
    )
    if context_window is not None:
        config["model_context_window"] = context_window
    max_output_tokens = _positive_int_model_option(
        model_options,
        CLOUD_MODEL_MAX_OUTPUT_TOKENS_OPTION,
    )
    if max_output_tokens is not None:
        config["max_output_tokens"] = max_output_tokens
    catalog_model_id = _string_model_option(
        model_options,
        CLOUD_MODEL_CODEX_CATALOG_MODEL_ID_OPTION,
    )
    if catalog_model_id:
        config["codex_catalog_model_id"] = catalog_model_id


def _apply_runtime_task_target(
    execution_request,
    target: RuntimeTaskTarget,
) -> None:
    execution_request.device_id = target.device_id
    execution_request.execution_target_type = "local"
    execution_request.workspace_source = target.workspace_source
    execution_request.project_workspace_path = target.workspace_path or None
    project_workspace = dict((execution_request.workspace or {}).get("project") or {})
    project_workspace.update(
        {
            "project_id": target.project.id if target.project else None,
            "workspace_source": target.workspace_source,
            "execution_target_type": "local",
            "device_id": target.device_id,
        }
    )
    if target.workspace_path:
        project_workspace["project_workspace_path"] = target.workspace_path
        project_workspace["local_path"] = target.workspace_path
    workspace = dict(execution_request.workspace or {})
    workspace["project"] = project_workspace
    execution_request.workspace = workspace


def _apply_runtime_model_options(
    db: Session,
    execution_request,
    user: User,
    payload: SimpleNamespace,
) -> None:
    from app.services.chat.trigger.request_preparation import (
        _apply_user_runtime_config,
        _reasoning_from_model_options,
        _service_tier_from_model_options,
    )
    from app.services.wework_model_config import merge_model_reasoning

    reasoning_config = merge_model_reasoning(
        execution_request.model_config, _reasoning_from_model_options(payload)
    )
    if reasoning_config:
        execution_request.model_config["reasoning"] = reasoning_config
    service_tier = _service_tier_from_model_options(payload)
    if service_tier:
        execution_request.model_config["service_tier"] = service_tier
    permission_mode = payload.model_options.get("permissionMode")
    if permission_mode is None:
        permission_mode = payload.model_options.get("permission_mode")
    if permission_mode is not None:
        permission_profile = RUNTIME_PERMISSION_MODE_OPTIONS.get(permission_mode)
        if permission_profile is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid runtime permission mode",
            )
        execution_request.runtime_permission_profile = permission_profile
    _apply_user_runtime_config(db, execution_request, user)
    execution_request.reasoning_config = (
        reasoning_config or execution_request.model_config.get("reasoning")
    )


def _apply_runtime_attachments(
    db: Session,
    execution_request,
    user_id: int,
    attachment_ids: list[int],
) -> None:
    """Attach existing uploaded contexts without linking them to transient subtasks."""

    execution_request.attachments = _runtime_attachment_payloads(
        db,
        user_id,
        attachment_ids,
    )


def _runtime_create_attachment_payloads(
    db: Session,
    user_id: int,
    request: RuntimeTaskCreateRequest,
) -> list[dict[str, Any]]:
    """Materialize owned attachment IDs and preserve unique direct attachments."""

    materialized = _runtime_attachment_payloads(db, user_id, request.attachment_ids)
    merged = list(materialized)
    seen_ids = {
        attachment.get("id")
        for attachment in materialized
        if attachment.get("id") is not None
    }
    for attachment in request.attachments:
        attachment_id = attachment.get("id")
        if attachment_id is not None and attachment_id in seen_ids:
            continue
        merged.append(dict(attachment))
        if attachment_id is not None:
            seen_ids.add(attachment_id)
    return merged


def _runtime_attachment_payloads(
    db: Session,
    user_id: int,
    attachment_ids: list[int],
) -> list[dict[str, Any]]:
    if not attachment_ids:
        return []

    contexts = (
        db.query(SubtaskContext)
        .filter(
            SubtaskContext.id.in_(attachment_ids),
            SubtaskContext.user_id == user_id,
            SubtaskContext.context_type == ContextType.ATTACHMENT.value,
            SubtaskContext.status == ContextStatus.READY.value,
        )
        .order_by(SubtaskContext.id.asc())
        .all()
    )
    return [
        {
            "id": context.id,
            "original_filename": context.original_filename,
            "mime_type": context.mime_type,
            "file_size": context.file_size,
            "subtask_id": context.subtask_id,
            "file_extension": context.file_extension,
        }
        for context in contexts
    ]


def _get_user(db: Session, user_id: int) -> User:
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User not found",
        )
    return user


def _build_runtime_send_execution_request(
    *,
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
    message: str,
    attachment_ids: list[int],
    model_selection: Optional[RuntimeModelSelection] = None,
    additional_context: Optional[dict[str, dict[str, Any]]] = None,
):
    """Compile a Wework continuation using its immutable Team binding."""
    target = RuntimeTaskTarget(
        device_id=address.device_id,
        workspace_path=address.workspace_path or "",
        project=None,
        workspace_source="local_path",
    )
    team_id = _runtime_address_team_id(address)
    handle = address.runtime_handle or {}
    provider_instance_id = handle.get("providerInstanceId") or (
        model_selection.options.get("providerInstanceId") if model_selection else None
    )
    runtime = handle.get("runtime") or ("acp" if provider_instance_id else "codex")
    request = RuntimeTaskMaterializeRequest(
        schemaVersion=3 if team_id is not None else 2,
        wegentTeamId=team_id,
        newSession=False,
        taskId=address.local_task_id,
        deviceId=address.device_id,
        workspacePath=address.workspace_path,
        runtime=runtime,
        providerInstanceId=provider_instance_id,
        message=message,
        modelId=model_selection.model_name if model_selection else None,
        modelType=model_selection.model_type if model_selection else None,
        modelOptions=model_selection.options if model_selection else {},
        attachmentIds=attachment_ids,
        additionalContext=additional_context,
        origin=handle.get("origin"),
        cloudProjectId=handle.get("cloudProjectId"),
    )
    with _shared_runtime_agent(db, user_id, request) as shared_agent:
        execution_request = _build_runtime_execution_request(
            db=db,
            user_id=user_id,
            request=request,
            target=target,
            shared_agent=shared_agent,
            allow_personal_runtime_control=handle.get("personalRuntimeControl") is True,
        )
    execution_request.new_session = False
    return execution_request


def _runtime_address_team_id(address: RuntimeTaskAddress) -> Optional[int]:
    """Read the additive Team binding used by new Wework clients."""

    handle = address.runtime_handle
    if not isinstance(handle, dict):
        return None
    binding = handle.get("wegentTeam")
    if not isinstance(binding, dict):
        return None
    team_id = binding.get("id")
    return team_id if isinstance(team_id, int) and team_id > 0 else None


def _ensure_owned_device(db: Session, user_id: int, device_id: str) -> None:
    if device_service.get_device_by_device_id(db, user_id, device_id):
        return
    if resolve_runtime_route_identity(
        db,
        user_id=user_id,
        submitted_device_id=device_id,
    ):
        return
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Device not found or access denied",
    )


def _touch_workspace_mapping(
    db: Session,
    user_id: int,
    address: RuntimeTaskAddress,
) -> Optional[DeviceWorkspaceResponse]:
    if not address.workspace_path:
        return None
    return touch_device_workspace_kind(
        db=db,
        user_id=user_id,
        device_id=address.device_id,
        workspace_path_hash=workspace_path_hash(address.workspace_path),
    )
