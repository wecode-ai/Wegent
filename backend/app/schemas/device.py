# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Device schemas for request/response validation.
"""

from datetime import datetime
from enum import Enum
from typing import Any, Callable, Dict, List, Literal, Optional, Union

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    StrictBool,
    StrictInt,
    ValidationError,
    field_validator,
    model_serializer,
    model_validator,
)


class DeviceStatusEnum(str, Enum):
    """Device online status enumeration."""

    ONLINE = "online"
    OFFLINE = "offline"
    BUSY = "busy"


class DeviceType(str, Enum):
    """Device type enumeration.

    Defines the type of device, supporting local devices and cloud providers.
    """

    LOCAL = "local"
    APP = "app"
    CLOUD = "cloud"
    REMOTE = "remote"


class BindShell(str, Enum):
    """Bind shell type enumeration.

    Defines which shell runtime the device is bound to.
    """

    CLAUDECODE = "claudecode"
    OPENCLAW = "openclaw"


class DeviceConnectionMode(str, Enum):
    """Device connection mode enumeration.

    Defines how the device connects to the backend.
    """

    WEBSOCKET = "websocket"
    # Future connection modes (not implemented yet):
    # API = "api"  # For cloud provider API-based connections


class DeviceRunningTask(BaseModel):
    """Information about a task running on a device."""

    task_id: int = Field(..., description="Parent task ID")
    subtask_id: int = Field(..., description="Subtask ID")
    title: str = Field(..., description="Task title")
    status: str = Field(..., description="Task status")
    created_at: Optional[str] = Field(None, description="Task creation timestamp")


class RuntimeWorktreeFeatures(BaseModel):
    """Runtime-owned managed Worktree feature contract."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    version: int = Field(..., ge=1)
    managed: bool = False
    deferred_prepare: bool = Field(False, alias="deferredPrepare")
    snapshots: bool = False
    restore: bool = False
    preflight: bool = False
    persistent_storage_verified: bool = Field(
        False,
        alias="persistentStorageVerified",
    )


class RuntimeTaskCreateFeatures(BaseModel):
    """Runtime task creation protocol and semantic feature support."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    schema_versions: List[int] = Field(
        default_factory=list,
        alias="schemaVersions",
    )
    features: Dict[str, bool] = Field(default_factory=dict)


class RuntimeInteractiveSessionFeatures(BaseModel):
    """Interactive sessions exposed by the connected Runtime."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    code_server: bool = Field(True, alias="codeServer")
    terminal: bool = True


class RuntimeProjectEditingFeatures(BaseModel):
    """Independent project editing capabilities; unknown flags grant no writes."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    multi_roots: Optional[bool] = Field(None, alias="multiRoots")
    ai_settings: Optional[bool] = Field(None, alias="aiSettings")
    default_project_space: Optional[bool] = Field(None, alias="defaultProjectSpace")
    plugins: Optional[bool] = None

    @field_validator(
        "multi_roots", "ai_settings", "default_project_space", "plugins", mode="before"
    )
    @classmethod
    def normalize_flag(cls, value: Any) -> Optional[bool]:
        return value if isinstance(value, bool) else None


class RuntimeProtocolFeatures(BaseModel):
    """An explicitly advertised optional Runtime wire protocol."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    protocol_version: StrictInt = Field(..., ge=1, alias="protocolVersion")


_runtime_feature_normalizers: dict[str, Callable[[Any], Any | None]] = {}


def register_runtime_feature_normalizer(
    name: str, normalizer: Callable[[Any], Any | None]
) -> None:
    """Allow a distribution to validate one optional Runtime feature."""
    if not name or name in _runtime_feature_normalizers:
        raise ValueError(f"Runtime feature '{name}' is already registered")
    _runtime_feature_normalizers[name] = normalizer


class RuntimeRemoteTaskAccessFeatures(BaseModel):
    """Target-local consent; missing or malformed metadata grants no access."""

    version: Literal[1]
    enabled: StrictBool
    task_creation: StrictBool = Field(default=False, alias="taskCreation")

    @field_validator("version", mode="before")
    @classmethod
    def validate_version(cls, value: Any) -> int:
        if type(value) is not int or value != 1:
            raise ValueError("Unsupported remote task access version")
        return value


class RuntimeFeatures(BaseModel):
    """Online features implemented by the currently connected Runtime."""

    model_config = ConfigDict(populate_by_name=True, extra="allow")

    schema_version: int = Field(..., ge=1, alias="schemaVersion")
    runtime_task_create: Optional[RuntimeTaskCreateFeatures] = Field(
        default=None,
        alias="runtimeTaskCreate",
    )
    interactive_sessions: Optional[RuntimeInteractiveSessionFeatures] = Field(
        default=None,
        alias="interactiveSessions",
    )
    worktrees: Optional[RuntimeWorktreeFeatures] = None
    project_editing: Optional[RuntimeProjectEditingFeatures] = Field(
        default=None, alias="projectEditing"
    )
    plugin_sync: Optional[RuntimeProtocolFeatures] = Field(
        default=None, alias="pluginSync"
    )
    connection_events: Optional[RuntimeProtocolFeatures] = Field(
        default=None, alias="connectionEvents"
    )
    project_task_close: StrictBool | None = Field(
        default=None, alias="projectTaskClose"
    )
    remote_task_access: Optional[RuntimeRemoteTaskAccessFeatures] = Field(
        default=None, alias="remoteTaskAccess"
    )

    @field_validator("remote_task_access", mode="before")
    @classmethod
    def normalize_remote_task_access(cls, value: Any) -> Any:
        try:
            return RuntimeRemoteTaskAccessFeatures.model_validate(value)
        except ValidationError:
            return None

    @field_validator("project_task_close", mode="before")
    @classmethod
    def normalize_project_task_close(cls, value: Any) -> bool | None:
        return value if type(value) is bool else None

    @field_validator("plugin_sync", "connection_events", mode="before")
    @classmethod
    def normalize_protocol_feature(
        cls, value: Any
    ) -> Optional[RuntimeProtocolFeatures]:
        # A malformed optional feature must not erase unrelated capabilities.
        try:
            return RuntimeProtocolFeatures.model_validate(value)
        except ValidationError:
            return None

    @field_validator("project_editing", mode="before")
    @classmethod
    def normalize_project_editing(cls, value: Any) -> Any:
        # Retain malformed advertisements conservatively instead of inferring a legacy contract.
        return value if isinstance(value, (dict, RuntimeProjectEditingFeatures)) else {}

    @model_serializer(mode="wrap")
    def serialize_features(self, handler: Any) -> Dict[str, Any]:
        result = handler(self)
        if self.project_editing is None:
            result.pop("projectEditing", None)
            result.pop("project_editing", None)
        if self.plugin_sync is None:
            result.pop("pluginSync", None)
            result.pop("plugin_sync", None)
        if self.connection_events is None:
            result.pop("connectionEvents", None)
            result.pop("connection_events", None)
        if self.project_task_close is None:
            result.pop("projectTaskClose", None)
            result.pop("project_task_close", None)
        if self.remote_task_access is None:
            result.pop("remoteTaskAccess", None)
            result.pop("remote_task_access", None)
        return result

    @model_validator(mode="before")
    @classmethod
    def normalize_extensions(cls, value: Any) -> Any:
        """Keep only registered extension features after validation."""
        if not isinstance(value, dict):
            return value
        normalized = dict(value)
        known = set(cls.model_fields)
        known.update(field.alias for field in cls.model_fields.values() if field.alias)
        for name in tuple(normalized):
            if name in known:
                continue
            normalizer = _runtime_feature_normalizers.get(name)
            result = normalizer(normalized[name]) if normalizer else None
            if result is None:
                normalized.pop(name)
            else:
                normalized[name] = result
        return normalized


def _normalize_runtime_features(value: Any) -> Optional[RuntimeFeatures]:
    """Drop malformed metadata without erasing explicit project write denials."""

    if value is None:
        return None
    try:
        return RuntimeFeatures.model_validate(value)
    except ValidationError:
        if not isinstance(value, dict):
            return None
        editing_key = next(
            (key for key in ("projectEditing", "project_editing") if key in value), None
        )
        if editing_key is None:
            return None
        editing = value[editing_key]
        denied_flags = (
            {key: False for key, flag in editing.items() if flag is False}
            if isinstance(editing, dict)
            else {}
        )
        try:
            header = RuntimeFeatures.model_validate(
                {
                    "schemaVersion": value.get(
                        "schemaVersion", value.get("schema_version")
                    )
                }
            )
            schema_version = header.schema_version
        except ValidationError:
            schema_version = 1
        return RuntimeFeatures.model_validate(
            {"schemaVersion": schema_version, "projectEditing": denied_flags}
        )


class DeviceInfo(BaseModel):
    """Response schema for device information."""

    id: int = Field(..., description="Device CRD ID in kinds table")
    execution_target_id: Optional[str] = Field(
        None, description="Record-scoped app route; logical device IDs remain unchanged"
    )
    device_id: str = Field(..., description="Device unique identifier")
    name: str = Field(..., description="Device name")
    status: DeviceStatusEnum = Field(..., description="Device online status")
    is_default: bool = Field(False, description="Whether this is the default device")
    last_heartbeat: Optional[datetime] = Field(
        None, description="Last heartbeat timestamp"
    )
    # Device type and connection mode
    device_type: DeviceType = Field(
        DeviceType.LOCAL, description="Device type (local, app, cloud, or remote)"
    )
    connection_mode: DeviceConnectionMode = Field(
        DeviceConnectionMode.WEBSOCKET, description="How device connects to backend"
    )
    capabilities: Optional[List[str]] = Field(
        None, description="Device capabilities/tags (e.g., 'gpu', 'high-memory')"
    )
    slot_used: int = Field(0, description="Number of slots currently in use")
    slot_max: int = Field(0, description="Latest observed Runtime task limit")
    running_tasks: List[DeviceRunningTask] = Field(
        default_factory=list, description="List of tasks running on this device"
    )
    # Version information
    executor_version: Optional[str] = Field(
        None, description="Device's current executor version"
    )
    latest_version: Optional[str] = Field(
        None, description="Latest available executor version"
    )
    update_available: bool = Field(False, description="Whether an update is available")
    # Network information
    client_ip: Optional[str] = Field(None, description="Device's client IP address")
    runtime_transfer_host: Optional[str] = Field(
        None, description="Host peers should use for runtime direct transfers"
    )
    runtime_transfer_port: Optional[int] = Field(
        None,
        ge=1,
        le=65535,
        description="Executor session gateway port for direct transfers",
    )
    runtime_instance_id: Optional[str] = Field(
        None, description="Stable runtime installation ID shared by all routes"
    )
    app_device_id: Optional[str] = Field(
        None, description="Desktop app IPC device ID for app registrations"
    )
    socket_device_id: Optional[str] = Field(
        None, description="Online WebSocket route device ID for relay-backed devices"
    )
    runtime_features: Optional[RuntimeFeatures] = Field(
        None,
        description="Features reported by the currently online Runtime instance",
    )
    # Cloud device specific config
    cloud_config: Optional[Dict[str, Any]] = Field(
        None, description="Cloud device configuration (only for cloud devices)"
    )
    # Remote device specific config
    remote_config: Optional[Dict[str, Any]] = Field(
        None, description="Remote device configuration (only for remote devices)"
    )
    # Shell binding type
    bind_shell: BindShell = Field(
        BindShell.CLAUDECODE,
        description="Shell runtime binding (claudecode or openclaw)",
    )

    class Config:
        from_attributes = True


class DeviceListResponse(BaseModel):
    """Response schema for listing online devices."""

    items: List[DeviceInfo]
    total: int


class DeviceCommandRequest(BaseModel):
    """Request model for executing a command on a local device."""

    command_key: str = Field(
        ...,
        min_length=1,
        description="Configured command key to execute",
    )
    path: Optional[str] = Field(None, description="Execution path for the command")
    args: List[str] = Field(
        default_factory=list,
        description="Command arguments appended after the configured command",
    )
    cwd: Optional[str] = Field(
        None,
        description="Deprecated alias for path; path takes precedence when both are set",
    )
    env: Dict[str, str] = Field(
        default_factory=dict,
        description="Additional environment variables for the command",
    )
    timeout_seconds: int = Field(
        default=60,
        gt=0,
        le=600,
        description="Command timeout in seconds",
    )
    max_output_bytes: int = Field(
        default=1024 * 1024,
        gt=0,
        le=5 * 1024 * 1024,
        description="Maximum stdout and stderr bytes returned separately",
    )


class DeviceCommandResponse(BaseModel):
    """Response model for a completed local device command."""

    success: bool
    exit_code: Optional[int] = None
    stdout: Union[str, Dict[str, Any], List[str], List[Dict[str, Any]]] = ""
    stderr: str = ""
    duration: float
    timed_out: bool = False
    error: Optional[str] = None
    stdout_truncated: bool = False
    stderr_truncated: bool = False


class DeviceCapabilitySyncRequest(BaseModel):
    """Request model for syncing global local executor capabilities."""

    skill_ids: List[int] = Field(
        default_factory=list,
        description="Executable Skill Kind IDs to sync.",
    )
    installed_skill_ids: List[int] = Field(
        default_factory=list,
        description="InstalledSkill Kind IDs to resolve and sync.",
    )
    installed_mcp_ids: List[int] = Field(
        default_factory=list,
        description="InstalledMCP Kind IDs to resolve and sync.",
    )
    installed_plugin_ids: List[int] = Field(
        default_factory=list,
        description="InstalledPlugin Kind IDs to resolve and sync.",
    )
    mcp_ids: List[str] = Field(
        default_factory=list,
        description="Deprecated server-key based MCP IDs; use installed_mcp_ids.",
    )
    mode: Literal["merge", "replace"] = Field(
        "merge",
        description="How the device should apply the capability set.",
    )


class PersonalPluginSourceState(BaseModel):
    """Observed local author state, distinct from a managed release installation."""

    model_config = ConfigDict(extra="forbid")

    installed: StrictBool
    enabled: StrictBool
    version: Optional[str] = Field(None, min_length=1, pattern=r"\S")

    @model_serializer(mode="wrap")
    def serialize_source(self, handler: Any) -> Dict[str, Any]:
        result = handler(self)
        if self.version is None:
            result.pop("version", None)
        return result


class DeviceCapabilityItemResult(BaseModel):
    """Per-item capability sync result."""

    id: Optional[Union[int, str]] = None
    name: Optional[str] = None
    server_name: Optional[str] = None
    status: str = "ok"
    stage: Optional[str] = None
    error_code: Optional[str] = None
    retryable: Optional[bool] = None
    error: Optional[str] = None
    generation: Optional[StrictInt] = Field(None, ge=1)
    version: Optional[str] = None
    checksum: Optional[str] = None
    operation: Optional[Literal["upsert", "remove"]] = None
    source: Optional[PersonalPluginSourceState] = None

    @model_serializer(mode="wrap")
    def serialize_item(self, handler: Any) -> Dict[str, Any]:
        result = handler(self)
        for field in ("generation", "version", "checksum", "operation", "source"):
            if getattr(self, field) is None:
                result.pop(field, None)
        return result


class PluginSyncMetadata(BaseModel):
    """Snapshot identity echoed by a versioned plugin sync acknowledgement."""

    version: Literal[2]
    generation: StrictInt = Field(..., ge=1)
    complete: bool


class DeviceCapabilitySyncResult(BaseModel):
    """Per-device capability sync result."""

    # Only the server's owned Runtime route may bind a canonical receipt key.
    _canonical_device_id: Optional[str] = PrivateAttr(default=None)

    scope: Optional[str] = None
    plugin_sync: Optional[PluginSyncMetadata] = None
    desired_plugin_snapshot: Optional[Dict[str, Any]] = Field(
        default=None, exclude=True
    )

    device_id: str
    success: bool
    acknowledged: bool = Field(default=False, exclude=True)
    error: Optional[str] = None
    skills: List[DeviceCapabilityItemResult] = Field(default_factory=list)
    plugins: List[DeviceCapabilityItemResult] = Field(default_factory=list)
    mcps: List[DeviceCapabilityItemResult] = Field(default_factory=list)
    errors: List[Dict[str, Any]] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def serialize_result(self, handler: Any) -> Dict[str, Any]:
        result = handler(self)
        if self.plugin_sync is None:
            result.pop("plugin_sync", None)
        return result


class DeviceCapabilitySyncResponse(BaseModel):
    """Response model for capability sync requests."""

    success: bool = True
    device_id: str = ""
    mode: Literal["merge", "replace"] = "merge"
    skills: List[DeviceCapabilityItemResult] = Field(default_factory=list)
    plugins: List[DeviceCapabilityItemResult] = Field(default_factory=list)
    mcps: List[DeviceCapabilityItemResult] = Field(default_factory=list)
    errors: List[Dict[str, Any]] = Field(default_factory=list)
    synced: int = 0
    failed: int = 0
    skipped: int = 0
    results: List[DeviceCapabilitySyncResult] = Field(default_factory=list)


class DeviceRegisterPayload(BaseModel):
    """Payload for device registration via WebSocket."""

    device_id: str = Field(
        ...,
        min_length=1,
        max_length=100,
        description="Device unique identifier (self-generated)",
    )
    name: str = Field(
        ...,
        min_length=1,
        max_length=100,
        description="Device name (self-provided)",
    )
    device_type: DeviceType = Field(
        DeviceType.LOCAL,
        description="Device type (default: local)",
    )
    capabilities: Optional[List[str]] = Field(
        None,
        description="Device capabilities/tags (e.g., 'gpu', 'high-memory')",
    )
    executor_version: Optional[str] = Field(
        None,
        max_length=50,
        description="Executor version (e.g., '1.0.0')",
    )
    client_ip: Optional[str] = Field(
        None,
        max_length=50,
        description="Device's client IP address",
    )
    runtime_transfer_host: Optional[str] = Field(
        None,
        max_length=255,
        description="Host peers should use for runtime direct transfers",
    )
    runtime_transfer_port: Optional[int] = Field(
        None,
        ge=1,
        le=65535,
        description="Executor session gateway port for direct transfers",
    )
    runtime_instance_id: Optional[str] = Field(
        None,
        max_length=100,
        description="Stable runtime installation ID shared by all routes",
    )
    app_device_id: Optional[str] = Field(
        None,
        max_length=100,
        description="Desktop app IPC device ID when device_type is app",
    )
    runtime_features: Optional[RuntimeFeatures] = Field(
        None,
        description="Features implemented by this connected Runtime",
    )
    _validate_runtime_features = field_validator(
        "runtime_features",
        mode="before",
    )(_normalize_runtime_features)
    bind_shell: BindShell = Field(
        BindShell.CLAUDECODE,
        description="Shell runtime binding (claudecode or openclaw)",
    )


class RuntimeCapacityObservation(BaseModel):
    """Authoritative live capacity reported by the local Runtime scheduler."""

    limit: int = Field(..., ge=1, le=20)
    active: int = Field(..., ge=0)
    active_task_ids: List[str] = Field(default_factory=list, max_length=20)
    queued: int = Field(..., ge=0)

    @model_validator(mode="after")
    def validate_active_task_identity(self) -> "RuntimeCapacityObservation":
        normalized = [task_id.strip() for task_id in self.active_task_ids]
        if (
            any(not task_id for task_id in normalized)
            or len(set(normalized)) != len(normalized)
            or len(normalized) != self.active
        ):
            raise ValueError("active_task_ids must identify every active Runtime task")
        self.active_task_ids = normalized
        return self


class DeviceHeartbeatPayload(BaseModel):
    """Payload for device heartbeat via WebSocket."""

    device_id: str = Field(..., description="Device unique identifier")
    running_task_ids: List[int] = Field(
        default_factory=list, description="List of active task IDs on this device"
    )
    executor_version: Optional[str] = Field(
        None,
        max_length=50,
        description="Executor version (e.g., '1.0.0')",
    )
    capabilities: Optional[Dict[str, Any]] = Field(
        None,
        description="Sanitized local global capability state reported by executor",
    )
    runtime_auth_files: Optional[Dict[str, Any]] = Field(
        None,
        description="Sanitized runtime auth file existence state reported by executor",
    )
    runtime_transfer_host: Optional[str] = Field(
        None,
        max_length=255,
        description="Host peers should use for runtime direct transfers",
    )
    runtime_transfer_port: Optional[int] = Field(
        None,
        ge=1,
        le=65535,
        description="Executor session gateway port for direct transfers",
    )
    runtime_instance_id: Optional[str] = Field(
        None,
        min_length=1,
        max_length=100,
        description="Stable runtime installation ID for the capacity domain",
    )
    runtime_capacity: Optional[RuntimeCapacityObservation] = Field(
        None,
        description="Live scheduler capacity; missing observations cannot claim work",
    )
    runtime_features: Optional[RuntimeFeatures] = Field(
        None,
        description="Features implemented by the currently connected Runtime",
    )
    _validate_runtime_features = field_validator(
        "runtime_features",
        mode="before",
    )(_normalize_runtime_features)


class DeviceStatusPayload(BaseModel):
    """Payload for device status update via WebSocket."""

    device_id: str = Field(..., description="Device unique identifier")
    status: DeviceStatusEnum = Field(..., description="New device status")


class DeviceOnlineEvent(BaseModel):
    """Event payload for device coming online."""

    device_id: str
    name: str
    status: DeviceStatusEnum = DeviceStatusEnum.ONLINE


class DeviceOfflineEvent(BaseModel):
    """Event payload for device going offline."""

    device_id: str


class DeviceStatusEvent(BaseModel):
    """Event payload for device status change."""

    device_id: str
    status: DeviceStatusEnum


class DeviceSlotUpdateEvent(BaseModel):
    """Event payload for device slot usage change."""

    device_id: str
    slot_used: int
    slot_max: int
    running_tasks: List[DeviceRunningTask]


class DeviceUpgradeStatusEvent(BaseModel):
    """Event payload for device upgrade status updates.

    Sent from executor to backend to report upgrade progress and results.
    """

    device_id: str = Field(..., description="Device unique identifier")
    status: str = Field(
        ...,
        description="Upgrade status: checking | downloading | installing | restarting | success | error | skipped | busy",
    )
    message: str = Field(..., description="Human-readable status message")
    old_version: Optional[str] = Field(
        None, description="Version before upgrade (if applicable)"
    )
    new_version: Optional[str] = Field(
        None, description="Version after upgrade (if applicable)"
    )
    progress: Optional[int] = Field(
        None, description="Download progress (0-100, if applicable)"
    )
    error: Optional[str] = Field(
        None, description="Error details (if status is 'error')"
    )
