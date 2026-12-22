# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Device API endpoints for querying and managing user's local devices.

Devices are stored as Device CRD in the kinds table.
Online status is managed via Redis with heartbeat mechanism.
"""

import logging
from datetime import datetime
from typing import Any, Literal, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, status
from pydantic import BaseModel, Field, model_validator
from redis.exceptions import RedisError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.api.router import standalone_route
from app.core import security
from app.core.exceptions import CustomHTTPException
from app.models.user import User
from app.schemas.device import (
    DeviceCommandRequest,
    DeviceCommandResponse,
    DeviceInfo,
    DeviceListResponse,
)
from app.schemas.git_credentials import (
    DeviceGitAccountSyncRequest,
    DeviceGitAccountSyncResponse,
)
from app.services.device.cloud_device_restart import restart_cloud_device_for_upgrade
from app.services.device.command_service import (
    DeviceCommandConfigurationError,
    DeviceCommandError,
    DeviceCommandNotFoundError,
    DeviceCommandUnknownKeyError,
    execute_configured_device_command,
)
from app.services.device.git_credentials import (
    DeviceGitCredentialConflictError,
    DeviceGitCredentialNotFoundError,
    DeviceGitCredentialResolutionError,
    DeviceGitCredentialSyncError,
    DeviceGitCredentialTargetError,
    DeviceGitCredentialUnknownResultError,
    sync_git_accounts_to_device,
)
from app.services.device.runtime_rpc_service import RuntimeRpcError, runtime_rpc_service
from app.services.device_service import device_service

logger = logging.getLogger(__name__)

router = APIRouter()

# ==================== Request/Response Schemas ====================


class DeviceUpdateAliasRequest(BaseModel):
    """Request model for updating device alias (display name)."""

    alias: str = Field(
        ...,
        min_length=1,
        max_length=100,
        description="New display name (alias) for the device",
    )


class DeviceUpgradeRequest(BaseModel):
    """Request model for triggering a device upgrade."""

    force: bool = Field(
        default=False, description="Force upgrade even if already on latest version"
    )
    auto_confirm: bool = Field(
        default=True, description="Skip user confirmation prompts"
    )
    verbose: bool = Field(
        default=False, description="Enable verbose logging during upgrade"
    )
    force_stop_tasks: bool = Field(
        default=False,
        description="Allow the operation to interrupt running tasks",
    )
    registry: Optional[str] = Field(
        default=None, description="Optional: Override registry URL for update source"
    )
    registry_token: Optional[str] = Field(
        default=None, description="Optional: Auth token for private registry"
    )


class DeviceRuntimeSettingsUpdate(BaseModel):
    """Independent task concurrency limits for one connected device."""

    max_concurrent_tasks: Optional[int] = Field(default=None, ge=1, le=20)
    max_concurrent_stand_in_tasks: Optional[int] = Field(default=None, ge=1, le=20)
    max_concurrent_agent_tasks: Optional[int] = Field(default=None, ge=1, le=20)

    @model_validator(mode="after")
    def require_limit(self) -> "DeviceRuntimeSettingsUpdate":
        if not self.model_dump(exclude_none=True):
            raise ValueError("At least one concurrency limit is required")
        return self


class DeviceRuntimeSettingsResponse(BaseModel):
    """Current runtime capacity settings reported by one device."""

    device_id: str
    max_concurrent_tasks: int
    max_concurrent_stand_in_tasks: Optional[int] = None
    max_concurrent_agent_tasks: Optional[int] = None
    active_tasks: int = 0
    queued_tasks: int = 0


class DeviceUpgradeResponse(BaseModel):
    """Response model for device upgrade trigger."""

    success: bool = Field(
        ..., description="Whether the upgrade or restart was accepted"
    )
    message: str = Field(..., description="Human-readable status message")


# @router.get("/online", response_model=DeviceListResponse)
async def get_online_devices(
    db: Session = Depends(get_db),
    account: security.RuntimeAccount = Depends(security.get_runtime_account),
):
    """
    Get only online devices for the current user.

    Queries Redis for online device status and returns the list.
    This endpoint is for backward compatibility.

    Returns:
        DeviceListResponse with online devices list
    """
    devices = await device_service.get_online_devices(db, account.user.id)
    return DeviceListResponse(
        items=[DeviceInfo(**d) for d in devices],
        total=len(devices),
    )


# @router.put("/{device_id}/default")
async def set_default_device(
    device_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Set a device as the default executor.

    Only one device can be default at a time.
    Setting a new default will clear the previous default.

    Args:
        device_id: Device unique identifier

    Returns:
        Success message

    Raises:
        HTTPException 404: If device not found
    """
    success = device_service.set_device_as_default(db, current_user.id, device_id)
    if not success:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Device '{device_id}' not found",
        )
    return {"message": f"Device '{device_id}' set as default"}


# @standalone_route(router.delete("/records/{record_id}"))
async def delete_device_by_record(
    record_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
    offline_only: bool = False,
):
    from app.services.device.identity import DeviceIdentityConflictError
    from app.services.device.record_operations import delete_device_record

    try:
        deleted = await delete_device_record(
            db, current_user.id, record_id, offline_only=offline_only
        )
    except DeviceIdentityConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (RedisError, TimeoutError) as exc:
        db.rollback()
        raise HTTPException(
            status_code=503, detail="Device status is temporarily unavailable"
        ) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="Device record not found")
    return {"message": "Device registration removed"}


# @standalone_route(router.delete("/{device_id}"))
async def delete_device(
    device_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Delete a device registration.

    Only cloud devices may be removed while online or busy.
    Note: If the device reconnects via WebSocket, it will be re-registered.

    Args:
        device_id: Device unique identifier

    Returns:
        Success message

    Raises:
        HTTPException 404: If device not found
    """
    from app.services.device.identity import (
        DeviceIdentityConflictError,
        owned_active_device,
    )
    from app.services.device.record_operations import delete_device_record

    try:
        device = owned_active_device(db, current_user.id, device_id)
        success = False
        if device:
            record_id = device.id
            db.rollback()
            success = await delete_device_record(db, current_user.id, record_id)
    except (RedisError, TimeoutError) as exc:
        db.rollback()
        raise HTTPException(
            status_code=503, detail="Device status is temporarily unavailable"
        ) from exc
    except DeviceIdentityConflictError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=str(exc)
        ) from exc
    if not success:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Device '{device_id}' not found",
        )
    return {"message": f"Device '{device_id}' deleted"}


# @router.put("/{device_id}/alias")
async def update_device_alias(
    device_id: str,
    request: DeviceUpdateAliasRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Update a device's display name (alias).

    The alias is used for display purposes in the UI and does not affect
    the device's unique identifier (device_id).

    Args:
        device_id: Device unique identifier
        request: Request containing the new alias

    Returns:
        Success message with the new alias

    Raises:
        HTTPException 404: If device not found
    """
    success = device_service.update_device_alias(
        db, current_user.id, device_id, request.alias
    )
    if not success:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Device '{device_id}' not found",
        )
    logger.info(
        f"[Device Alias] Updated alias: user_id={current_user.id}, "
        f"device_id={device_id}, alias={request.alias}"
    )
    return {
        "message": f"Device alias updated to '{request.alias}'",
        "alias": request.alias,
    }


# @standalone_route(
#     router.post("/{device_id}/upgrade", response_model=DeviceUpgradeResponse)
# )
async def trigger_device_upgrade(
    device_id: str,
    request: DeviceUpgradeRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> DeviceUpgradeResponse:
    """
    Trigger a remote upgrade for a device.

    Cloud devices use the deployment's restart operation. Other devices receive
    an upgrade command via WebSocket.
    The device must be owned by the current user. WebSocket upgrades require
    an active connection.

    Args:
        device_id: The unique device identifier
        request: Upgrade configuration options
        db: Database session
        current_user: Authenticated user

    Returns:
        DeviceUpgradeResponse indicating success/failure

    Raises:
        HTTPException 404: If device not found or access denied
        HTTPException 400: If device is offline or has running tasks
    """
    user_id = current_user.id

    # Check if device exists and user owns it
    device_kind = device_service.get_device_by_device_id(db, user_id, device_id)
    if not device_kind:
        logger.warning(
            f"[Device Upgrade] Device not found or access denied: "
            f"user_id={user_id}, device_id={device_id}"
        )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Device not found or access denied",
        )

    from app.schemas.device import DeviceType
    from app.services.device.provider_factory import DeviceProviderFactory

    device_type_str = device_kind.json.get("spec", {}).get(
        "deviceType", DeviceType.LOCAL.value
    )
    device_type = DeviceType(device_type_str)

    if device_type == DeviceType.CLOUD:
        result = await restart_cloud_device_for_upgrade(
            db, device_kind, request.force_stop_tasks
        )
        if not result.success:
            raise HTTPException(
                status_code=(
                    status.HTTP_502_BAD_GATEWAY
                    if result.provider_configured
                    else status.HTTP_501_NOT_IMPLEMENTED
                ),
                detail=result.message,
            )
        return DeviceUpgradeResponse(success=True, message=result.message)

    provider = DeviceProviderFactory.get_provider(device_type)
    if provider is None:
        logger.error(
            f"[Device Upgrade] No provider found for device type: {device_type}, "
            f"user_id={user_id}, device_id={device_id}"
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"No provider available for device type: {device_type}",
        )
    device_info = await provider.get_status(db, user_id, device_id)

    # Check if device is online
    if device_info.get("status") != "online":
        logger.warning(
            f"[Device Upgrade] Device is offline: "
            f"user_id={user_id}, device_id={device_id}, status={device_info.get('status')}"
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Device is offline"
        )

    # Check if device has running tasks
    running_tasks = device_info.get("running_tasks", [])
    if running_tasks and not request.force_stop_tasks:
        logger.warning(
            f"[Device Upgrade] Device has {len(running_tasks)} running tasks: "
            f"user_id={user_id}, device_id={device_id}"
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Device has {len(running_tasks)} running task(s). "
            f"Wait for tasks to complete or use force_stop_tasks=true",
        )

    # Get socket_id from Redis
    online_info = await device_service.get_device_online_info(user_id, device_id)
    if not online_info:
        logger.error(
            f"[Device Upgrade] Device online info not found in Redis: "
            f"user_id={user_id}, device_id={device_id}"
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Device online information not found",
        )

    socket_id = online_info.get("socket_id")
    if not socket_id:
        logger.error(
            f"[Device Upgrade] Device socket_id not found: "
            f"user_id={user_id}, device_id={device_id}"
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Device socket information not found",
        )

    # Emit upgrade command via WebSocket
    try:
        from app.api.ws.device_namespace import device_namespace

        upgrade_params = {
            "force": request.force,
            "auto_confirm": request.auto_confirm,
            "verbose": request.verbose,
            "force_stop_tasks": request.force_stop_tasks,
            "registry": request.registry,
            "registry_token": request.registry_token,
        }

        success = await device_namespace.emit_upgrade_command(socket_id, upgrade_params)

        if success:
            logger.info(
                f"[Device Upgrade] Upgrade command sent: "
                f"user_id={user_id}, device_id={device_id}, socket_id={socket_id}"
            )
            return DeviceUpgradeResponse(
                success=True, message="Upgrade command sent to device"
            )
        else:
            logger.error(
                f"[Device Upgrade] Failed to emit upgrade command: "
                f"user_id={user_id}, device_id={device_id}"
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to send upgrade command to device",
            )

    except Exception as e:
        logger.exception(
            f"[Device Upgrade] Error triggering upgrade: "
            f"user_id={user_id}, device_id={device_id}, error={e}"
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to trigger upgrade: {str(e)}",
        )


def _runtime_settings_response(
    device_id: str, result: dict[str, Any]
) -> DeviceRuntimeSettingsResponse:
    limits = {
        "max_concurrent_tasks": result.get("maxConcurrentTasks", result.get("limit")),
        "max_concurrent_stand_in_tasks": result.get("maxConcurrentStandInTasks"),
        "max_concurrent_agent_tasks": result.get("maxConcurrentAgentTasks"),
    }
    if any(
        not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 20
        for key, value in limits.items()
        if key == "max_concurrent_tasks" or value is not None
    ):
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Device returned invalid runtime settings",
        )
    active = result.get("active", 0)
    queued = result.get("queued", 0)
    return DeviceRuntimeSettingsResponse(
        device_id=device_id,
        **limits,
        active_tasks=active if isinstance(active, int) else 0,
        queued_tasks=queued if isinstance(queued, int) else 0,
    )


# @standalone_route(
#     router.get(
#         "/{device_id}/runtime-settings",
#         response_model=DeviceRuntimeSettingsResponse,
#         response_model_exclude_none=True,
#     )
# )
async def get_device_runtime_settings(
    device_id: str,
    current_user: User = Depends(security.get_current_user),
) -> DeviceRuntimeSettingsResponse:
    """Read task concurrency by execution owner from one connected Runtime."""

    try:
        result = await runtime_rpc_service.call(
            user_id=current_user.id,
            device_id=device_id,
            method="runtime.capacity.get",
            payload={},
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    return _runtime_settings_response(device_id, result)


# @router.put(
#     "/{device_id}/runtime-settings",
#     response_model=DeviceRuntimeSettingsResponse,
#     response_model_exclude_none=True,
# )
async def update_device_runtime_settings(
    device_id: str,
    request: DeviceRuntimeSettingsUpdate,
    current_user: User = Depends(security.get_current_user),
) -> DeviceRuntimeSettingsResponse:
    """Persist and apply one connected Runtime's task concurrency settings."""

    try:
        await runtime_rpc_service.call(
            user_id=current_user.id,
            device_id=device_id,
            method="runtime.settings.update",
            payload={
                key: value
                for key, value in {
                    "maxConcurrentTasks": request.max_concurrent_tasks,
                    "maxConcurrentStandInTasks": request.max_concurrent_stand_in_tasks,
                    "maxConcurrentAgentTasks": request.max_concurrent_agent_tasks,
                }.items()
                if value is not None
            },
        )
        result = await runtime_rpc_service.call(
            user_id=current_user.id,
            device_id=device_id,
            method="runtime.capacity.get",
            payload={},
        )
    except RuntimeRpcError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    return _runtime_settings_response(device_id, result)


# @standalone_route(
#     router.post("/{device_id}/commands", response_model=DeviceCommandResponse)
# )
async def execute_device_command(
    device_id: str,
    request: DeviceCommandRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> DeviceCommandResponse:
    """
    Execute a shell command on an online local executor device.

    The backend sends a Socket.IO RPC to the target local executor and waits for
    the completed process result.
    """
    user_id = current_user.id
    try:
        result = await execute_configured_device_command(
            db=db,
            user_id=user_id,
            device_id=device_id,
            command_key=request.command_key,
            path=request.path or request.cwd,
            args=request.args,
            env=request.env,
            timeout_seconds=request.timeout_seconds,
            max_output_bytes=request.max_output_bytes,
            allow_app_device=False,
        )
    except DeviceCommandNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        )
    except DeviceCommandUnknownKeyError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )
    except DeviceCommandConfigurationError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=str(exc),
        )
    except DeviceCommandError as exc:
        logger.warning(
            "[Device Command] Command RPC failed: user_id=%s, device_id=%s, error=%s",
            user_id,
            device_id,
            exc,
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )

    logger.info(
        "[Device Command] Command completed: user_id=%s, device_id=%s, "
        "exit_code=%s, duration=%s",
        user_id,
        device_id,
        result.get("exit_code"),
        result.get("duration"),
    )
    return DeviceCommandResponse(**result)


# @standalone_route(
#     router.put(
#         "/{device_id}/git-accounts",
#         response_model=DeviceGitAccountSyncResponse,
#     )
# )
async def sync_device_git_accounts(
    device_id: str,
    request: DeviceGitAccountSyncRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> DeviceGitAccountSyncResponse:
    """Reconcile current-user Git credentials to one selected device."""

    try:
        return DeviceGitAccountSyncResponse(
            **await sync_git_accounts_to_device(
                db,
                user=current_user,
                device_id=device_id,
                allow_empty=request.allow_empty,
            )
        )
    except DeviceGitCredentialNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except DeviceGitCredentialConflictError as exc:
        raise CustomHTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
            error_code=exc.error_code,
        ) from exc
    except DeviceGitCredentialTargetError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
        ) from exc
    except DeviceGitCredentialResolutionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    except DeviceGitCredentialUnknownResultError as exc:
        raise CustomHTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=str(exc),
            error_code=exc.error_code,
        ) from exc
    except DeviceGitCredentialSyncError as exc:
        raise CustomHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
            error_code=exc.error_code,
        ) from exc


# ==================== Device Session Endpoints ====================


class DeviceSessionResponse(BaseModel):
    """Response model for device session creation."""

    session_id: str = Field(..., description="Unique session identifier")
    device_id: str = Field(..., description="Target device ID")
    type: Literal["terminal", "code_server"] = Field(
        ...,
        description="Session type",
    )
    path: str = Field(..., description="Working directory path")
    url: str = Field(default="", description="Browser-accessible session URL")
    transport: Literal["url", "socketio"] = Field(
        default="url",
        description="Browser transport for the interactive session",
    )
    expires_at: datetime | None = Field(
        default=None,
        description="UTC expiration time for the interactive session",
    )


class DeviceSessionCreate(BaseModel):
    """Request model for device session creation."""

    path: Optional[str] = Field(
        default=None,
        description="Optional working directory path",
    )


# @standalone_route(
#     router.post("/{device_id}/terminal", response_model=DeviceSessionResponse)
# )
async def start_device_terminal(
    device_id: str,
    payload: DeviceSessionCreate | None = Body(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """Start a terminal session on a device.

    Sends a Socket.IO RPC to the online device executor to start an embedded
    PTY session. Requires the device to be online.
    """
    from app.services.device.session_service import (
        DeviceSessionError,
        local_device_session_service,
    )

    requested_path = payload.path.strip() if payload and payload.path else ""
    session_path = requested_path
    try:
        result = await local_device_session_service.start_session(
            db=db,
            user_id=current_user.id,
            device_id=device_id,
            project_id=0,
            session_type="terminal",
            path=session_path,
            create_if_missing=not bool(requested_path),
            allow_app_device=False,
        )
    except DeviceSessionError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )

    return DeviceSessionResponse(
        session_id=result.get("session_id", ""),
        device_id=result.get("device_id", device_id),
        type="terminal",
        path=result.get("path", session_path),
        url=result.get("url", ""),
        transport=result.get("transport", "socketio"),
    )


# @standalone_route(
#     router.post("/{device_id}/code-server", response_model=DeviceSessionResponse)
# )
async def start_device_code_server(
    device_id: str,
    payload: DeviceSessionCreate | None = Body(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """Start a code-server (IDE) session on a device.

    Sends a Socket.IO RPC to the online device executor to start a
    code-server session. Requires the device to be online.
    """
    from app.services.device.session_service import (
        DeviceSessionError,
        local_device_session_service,
    )

    requested_path = payload.path.strip() if payload and payload.path else ""
    session_path = requested_path
    try:
        result = await local_device_session_service.start_session(
            db=db,
            user_id=current_user.id,
            device_id=device_id,
            project_id=0,
            session_type="code_server",
            path=session_path,
            create_if_missing=not bool(requested_path),
            allow_app_device=False,
        )
    except DeviceSessionError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )

    return DeviceSessionResponse(
        session_id=result.get("session_id", ""),
        device_id=result.get("device_id", device_id),
        type="code_server",
        path=result.get("path", session_path),
        url=result.get("url", ""),
        transport=result.get("transport", "url"),
    )
