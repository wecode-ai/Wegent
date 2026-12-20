# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""API schemas for project TODO delivery snapshots."""

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    computed_field,
    field_validator,
    model_validator,
)

from app.models.delivery import loop_datetime_value_is_unset
from app.schemas.cloud_project import SnowflakeId
from app.schemas.issue_workflow import IssueWorkflowInstance, WorkflowExecutionConfig
from app.schemas.loop_item_position import LoopItemPosition
from app.schemas.runner_routing import RunnerSelection
from app.schemas.runtime_work import RuntimeModelSelection
from app.schemas.tagging import MAX_TAGS_PER_ITEM, TagName
from app.schemas.tagging import normalize_tags as _normalize_tags
from app.utils.schedule_time import normalize_schedule_datetime


class LoopItemCreate(BaseModel):
    request_id: str | None = Field(default=None, min_length=1, max_length=64)
    personal_task: bool = False
    assignment_pending: bool = False
    runner_selection: RunnerSelection | None = None
    notify_assignee: bool = True
    title: str = Field(min_length=1, max_length=255)
    description: str = ""
    status: str | None = Field(default=None, max_length=32)
    assignee_user_id: int | None = None
    assignee_group_id: str | None = Field(default=None, max_length=64)
    assignee_agent_id: str | None = Field(default=None, max_length=64)
    assignee_team_id: int | None = Field(default=None, ge=1)
    priority: Literal["none", "low", "medium", "high", "urgent"] = "none"
    start_at: datetime | None = None
    due_at: datetime | None = None
    milestone_id: str | None = Field(default=None, max_length=64)
    parent_id: str | None = Field(default=None, max_length=64)
    tags: list[TagName] = Field(default_factory=list, max_length=MAX_TAGS_PER_ITEM)
    workflow: IssueWorkflowInstance | None = None
    execution_config: WorkflowExecutionConfig | None = None
    automation_rule_id: str | None = Field(default=None, max_length=64)

    _normalize = field_validator("tags", mode="before")(_normalize_tags)

    @model_validator(mode="after")
    def validate_assignee(self) -> "LoopItemCreate":
        selected = sum(
            value is not None
            for value in (
                self.assignee_user_id,
                self.assignee_group_id,
                self.assignee_agent_id,
                self.assignee_team_id,
            )
        )
        if selected + int(self.assignment_pending) > 1:
            raise ValueError("Only one assignee may be selected")
        if self.assignment_pending and self.personal_task:
            raise ValueError("Personal work already has an assignee")
        if (
            self.start_at
            and self.due_at
            and normalize_schedule_datetime(self.start_at)
            > normalize_schedule_datetime(self.due_at)
        ):
            raise ValueError("start_at cannot be after due_at")
        return self


class LoopItemUpdate(BaseModel):
    position: LoopItemPosition | None = None
    runner_selection: RunnerSelection | None = None
    notify_assignee: bool = True
    redeliver: bool = False
    version: int = Field(ge=1)
    archived: bool | None = None
    security_level: Literal["open", "related"] | None = None
    title: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = None
    status: str | None = Field(default=None, max_length=32)
    assignee_user_id: int | None = None
    assignee_group_id: str | None = Field(default=None, max_length=64)
    assignee_agent_id: str | None = Field(default=None, max_length=64)
    assignee_team_id: int | None = Field(default=None, ge=1)
    priority: Literal["none", "low", "medium", "high", "urgent"] | None = None
    start_at: datetime | None = None
    due_at: datetime | None = None
    milestone_id: str | None = Field(default=None, max_length=64)
    parent_id: str | None = Field(default=None, max_length=64)
    tags: list[TagName] | None = Field(default=None, max_length=MAX_TAGS_PER_ITEM)
    workflow: IssueWorkflowInstance | None = None
    execution_config: WorkflowExecutionConfig | None = None
    automation_rule_id: str | None = Field(default=None, max_length=64)

    _normalize = field_validator("tags", mode="before")(
        lambda value: None if value is None else _normalize_tags(value)
    )

    @model_validator(mode="after")
    def validate_assignee(self) -> "LoopItemUpdate":
        if "archived" in self.model_fields_set and self.archived is None:
            raise ValueError("archived cannot be null")
        if "security_level" in self.model_fields_set and self.security_level is None:
            raise ValueError("security_level cannot be null")
        values = [
            value
            for field, value in (
                ("assignee_user_id", self.assignee_user_id),
                ("assignee_group_id", self.assignee_group_id),
                ("assignee_agent_id", self.assignee_agent_id),
                ("assignee_team_id", self.assignee_team_id),
            )
            if field in self.model_fields_set and value is not None
        ]
        if len(values) > 1:
            raise ValueError("Only one assignee may be selected")
        if self.redeliver and (
            not self.assignee_user_id
            or not self.notify_assignee
            or self.model_fields_set
            - {"version", "assignee_user_id", "notify_assignee", "redeliver"}
        ):
            raise ValueError(
                "Redelivery requires only a human assignee and notification"
            )
        return self


class LoopItemDelete(BaseModel):
    version: int = Field(ge=1)


class LoopItemReorder(BaseModel):
    """Manual sibling order, optionally restricted to a status lane."""

    parent_id: str | None = Field(default=None, max_length=64)
    status: str | None = Field(default=None, max_length=32)
    item_ids: list[str] = Field(min_length=1, max_length=1000)


class LoopItemPermissions(BaseModel):
    edit_content: bool = False
    comment: bool = False
    assign: bool = False
    execute: bool = False


class LoopItemRead(BaseModel):
    activity_sequence: int | None = Field(default=None, ge=0)
    content_revision: int | None = Field(default=None, ge=0)


class IssueBadge(BaseModel):
    id: str
    label: str
    url: str = ""
    icon: str = ""
    tone: Literal["neutral", "success", "warning", "danger"] = "neutral"
    tooltip: str = ""


class IssueResourceParticipant(BaseModel):
    kind: Literal["agent", "group"]
    id: int
    name: str


class LoopItemResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    cloud_project_id: SnowflakeId
    sequence_number: int
    parent_id: str | None
    title: str
    description: str
    status: str
    assignee_user_id: int | None
    assignee_group_id: str | None = None
    coordination: dict[str, Any] | None = None
    assignee_group_name: str | None = None
    assignee_name: str | None = None
    assignee_agent_id: str | None = None
    assignee_agent_name: str | None = None
    assignee_team_id: int | None = None
    assignee_team_name: str | None = None
    resource_participants: list[IssueResourceParticipant] = Field(default_factory=list)
    ai_state: dict[str, Any] | None = None
    processing_actor: dict[str, str] | None = None
    human_waiting_since: str | None = None
    human_requests: list[dict[str, Any]] = Field(default_factory=list)
    personal_task_assignment_at: str | None = None
    execution_id: int | None = None
    execution_state: str | None = None
    execution_control_state: str | None = None
    execution_observed_state: str | None = None
    execution_sync_state: str | None = None
    execution_attempt_no: int | None = None
    execution_last_event_seq: int | None = None
    can_approve: bool = False
    assignment_history: list[dict[str, Any]] = Field(default_factory=list)
    status_history: list[dict[str, Any]] = Field(default_factory=list)
    approval: dict[str, Any] | None = None
    human_task_binding: dict[str, str] | None = None
    queued_at: str | None = None
    execution_note: str | None = None
    execution_error: str | None = None
    automation: dict[str, Any] | None = None
    workflow: IssueWorkflowInstance | None = None
    execution_config: WorkflowExecutionConfig | None = None
    priority: str
    start_at: datetime | None = None
    due_at: datetime | None
    sort_order: int
    milestone_id: str | None = None
    tags: list[str] = []
    created_by_user_id: int
    created_by_user_name: str | None = None
    invited_only: bool = False
    can_view_detail: bool = True
    security_level: Literal["open", "related"] = "open"
    can_edit: bool = True
    permissions: LoopItemPermissions = Field(default_factory=LoopItemPermissions)
    detail_loaded: bool = True
    badges: list[IssueBadge] = Field(default_factory=list)
    content_revision: int = 1
    activity_read_sequence: int = 0
    is_unread: bool = False
    current_delivery_id: str | None
    version: int
    created_at: datetime
    updated_at: datetime
    completed_at: datetime | None

    @model_validator(mode="before")
    @classmethod
    def populate_tags(cls, value: object) -> object:
        """Fill tags and metadata-derived fields when the input has no tags key."""
        if isinstance(value, dict):
            metadata = value.get("metadata_json")
            value = {
                **value,
                "personal_task_assignment_at": (
                    metadata.get(
                        "personal_task_assignment_at",
                        value.get("personal_task_assignment_at"),
                    )
                    if isinstance(metadata, dict)
                    else value.get("personal_task_assignment_at")
                ),
            }
        if isinstance(value, dict) and "tags" not in value:
            metadata = value.get("metadata_json")
            metadata = metadata if isinstance(metadata, dict) else {}
            ai_state = (
                value.get("ai_state")
                if value.get("ai_state") is not None
                else (
                    metadata.get("ai_state")
                    if isinstance(metadata.get("ai_state"), dict)
                    else None
                )
            )
            assignment_history = (
                value.get("assignment_history")
                if value.get("assignment_history") is not None
                else (
                    metadata.get("assignment_history")
                    if isinstance(metadata.get("assignment_history"), list)
                    else []
                )
            )
            status_history = (
                value.get("status_history")
                if value.get("status_history") is not None
                else (
                    metadata.get("status_history")
                    if isinstance(metadata.get("status_history"), list)
                    else []
                )
            )
            approval = (
                value.get("approval")
                if value.get("approval") is not None
                else (
                    metadata.get("approval")
                    if isinstance(metadata.get("approval"), dict)
                    else None
                )
            )
            workflow = (
                value.get("workflow")
                if value.get("workflow") is not None
                else (
                    metadata.get("workflow")
                    if isinstance(metadata.get("workflow"), dict)
                    else None
                )
            )
            execution_config = (
                value.get("execution_config")
                if value.get("execution_config") is not None
                else (
                    metadata.get("execution_config")
                    if isinstance(metadata.get("execution_config"), dict)
                    else None
                )
            )
            queued_at_value = value.get("queued_at")
            if isinstance(queued_at_value, datetime):
                queued_at = queued_at_value.isoformat()
            elif isinstance(queued_at_value, str):
                queued_at = queued_at_value
            else:
                queued_at = metadata.get("queued_at")
            return {
                **value,
                "badges": value.get("badges", metadata.get("badges", [])),
                "milestone_id": value.get("milestone_id", metadata.get("milestone_id")),
                "tags": _normalize_tags(metadata.get("tags")),
                "ai_state": ai_state,
                "processing_actor": value.get("processing_actor"),
                "human_waiting_since": value.get("human_waiting_since"),
                "personal_task_assignment_at": metadata.get(
                    "personal_task_assignment_at",
                    value.get("personal_task_assignment_at"),
                ),
                "human_requests": value.get(
                    "human_requests", metadata.get("human_requests", [])
                ),
                "execution_state": (
                    value.get("execution_state")
                    if value.get("execution_state") is not None
                    else metadata.get("execution_state")
                ),
                "assignment_history": assignment_history,
                "status_history": status_history,
                "approval": approval,
                "workflow": workflow,
                "execution_config": execution_config,
                "queued_at": queued_at,
                "execution_note": (
                    value.get("execution_note")
                    if value.get("execution_note") is not None
                    else metadata.get("execution_note")
                ),
                "execution_error": (
                    value.get("execution_error")
                    if value.get("execution_error") is not None
                    else metadata.get("execution_error")
                ),
                "automation": (
                    value.get("automation")
                    if value.get("automation") is not None
                    else metadata.get("automation")
                ),
            }
        return value

    @field_validator(
        "parent_id", "current_delivery_id", "assignee_agent_id", mode="before"
    )
    @classmethod
    def normalize_empty_id(cls, value: object) -> object:
        return None if value == "" else value

    @field_validator("assignee_user_id", "assignee_team_id", mode="before")
    @classmethod
    def normalize_empty_numeric_assignee_id(cls, value: object) -> object:
        return None if value == 0 else value

    @field_validator("start_at", "due_at", "completed_at", mode="before")
    @classmethod
    def normalize_unset_datetime(cls, value: object) -> object:
        if isinstance(value, datetime) and loop_datetime_value_is_unset(value):
            return None
        if isinstance(value, str) and value.startswith(
            ("1970-01-01 00:00:00", "1970-01-01 00:00:01")
        ):
            return None
        return value


class LoopItemReadResponse(LoopItemResponse):
    notifications_marked_read: int


class IssueDetailParticipant(BaseModel):
    user_id: int
    user_name: str | None
    direct: bool


class IssueDetailResource(IssueResourceParticipant):
    team_id: int | None = None


class IssueDetailEditContext(BaseModel):
    participants: list[IssueDetailParticipant]
    resources: list[IssueDetailResource]
    archived: bool
    has_shared_source: bool


class LoopItemDetailResponse(LoopItemResponse):
    edit_context: IssueDetailEditContext | None = None
    related_issues: list[LoopItemResponse] = Field(default_factory=list)


class LoopItemListResponse(BaseModel):
    items: list[LoopItemResponse]


class ArchivedLoopItemResponse(LoopItemResponse):
    archived_at: datetime


class ArchivedLoopItemPageResponse(BaseModel):
    items: list[ArchivedLoopItemResponse]
    next_cursor: str | None = None


class LoopItemRestoreResponse(BaseModel):
    items: list[LoopItemResponse]


class LoopItemCommentCreate(BaseModel):
    body: str = Field(min_length=1)


class LoopItemCommentResponse(BaseModel):
    id: str
    body: str
    author: str
    web_url: str | None = None
    created_at: datetime
    updated_at: datetime


class CollaborationMessageImportResponse(BaseModel):
    issue: LoopItemResponse
    comment: LoopItemCommentResponse | None = None


class LoopItemAttachmentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    loop_item_id: str
    display_name: str
    content_type: str | None
    size_bytes: int
    sha256: str
    created_by_user_id: int
    created_at: datetime
    markdown: str | None = None

    @computed_field
    @property
    def markdown_url(self) -> str:
        return f"wegent://attachments/{self.id}"

    @model_validator(mode="after")
    def populate_markdown(self) -> "LoopItemAttachmentResponse":
        if self.markdown is None:
            self.markdown = (
                f"[{self.display_name}]({self.markdown_url})\n"
                f"<!-- wegent-attachment:{self.id} -->"
            )
        return self

    @field_validator("content_type", mode="before")
    @classmethod
    def normalize_empty_content_type(cls, value: object) -> object:
        return None if value == "" else value


class LoopItemAttachmentAccessResponse(BaseModel):
    url: str
    expires_in_seconds: int


class ProjectLoopItemAttachmentResponse(LoopItemAttachmentResponse):
    loop_item_title: str


class ProjectLoopItemAttachmentListResponse(BaseModel):
    items: list[ProjectLoopItemAttachmentResponse]


class LoopItemAttachmentImport(BaseModel):
    context_ids: list[int] = Field(min_length=1)


class LoopItemCollaboratorCreate(BaseModel):
    user_id: int = Field(ge=1)


class LoopItemCollaboratorResponse(BaseModel):
    id: SnowflakeId
    loop_item_id: str
    user_id: int
    user_name: str
    email: str | None
    source: str
    added_by_user_id: int
    created_at: datetime


class LoopItemTaskBind(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    stand_in_pending: bool | None = Field(default=None, alias="standInPending")
    stand_in_conversation_id: str | None = Field(
        default=None, alias="standInConversationId", min_length=1, max_length=255
    )

    device_id: str = Field(alias="deviceId", min_length=1, max_length=100)
    task_id: str = Field(alias="taskId", min_length=1, max_length=255)
    task_title: str | None = Field(default=None, alias="taskTitle", max_length=255)
    backend_task_id: int | None = Field(default=None, alias="backendTaskId")
    wegent_team_id: int | None = Field(default=None, alias="wegentTeamId", gt=0)
    model_selection: RuntimeModelSelection | None = Field(
        default=None,
        alias="modelSelection",
    )
    execution_context: dict[str, Any] | None = Field(
        default=None,
        alias="executionContext",
    )
    workflow_node_id: str | None = Field(
        default=None,
        alias="workflowNodeId",
        min_length=1,
        max_length=64,
        pattern=r"^[A-Za-z0-9_-]+$",
    )
    human_assignment_id: str | None = Field(
        default=None,
        alias="humanAssignmentId",
        min_length=1,
        max_length=64,
    )
    dispatch_id: str | None = Field(
        default=None,
        alias="dispatchId",
        min_length=1,
        max_length=255,
    )
    dispatch_round_id: str | None = Field(
        default=None,
        alias="dispatchRoundId",
        min_length=1,
        max_length=128,
    )
    assignment_id: str | None = Field(
        default=None,
        alias="assignmentId",
        min_length=1,
        max_length=128,
    )
    issue_assignment_id: str | None = Field(
        default=None,
        alias="issueAssignmentId",
        min_length=1,
        max_length=128,
    )


class LoopItemTaskBindingResponse(BaseModel):
    stand_in_pending: bool | None = None
    model_config = ConfigDict(from_attributes=True, populate_by_name=True)

    id: SnowflakeId
    cloud_project_id: SnowflakeId
    loop_item_id: str | None
    task_user_id: int
    device_id: str | None
    task_id: str
    task_title: str | None
    backend_task_id: int | None
    model_selection: RuntimeModelSelection | None = Field(
        default=None,
        alias="modelSelection",
    )
    execution_context: dict[str, Any] | None = Field(
        default=None,
        alias="executionContext",
    )
    workflow_node_id: str | None = None
    human_assignment_id: str | None = None
    dispatch_id: str | None = None
    dispatch_round_id: str | None = None
    assignment_id: str | None = None
    change_requests: list[dict[str, Any]] = Field(default_factory=list)
    linked_by_user_id: int
    linked_at: datetime
    unlinked_at: datetime | None

    @field_validator("cloud_project_id", mode="before")
    @classmethod
    def normalize_missing_project(cls, value: object) -> object:
        return "" if value is None else value

    @field_validator("loop_item_id", "task_title", mode="before")
    @classmethod
    def normalize_empty_text(cls, value: object) -> object:
        return None if value == "" else value

    @field_validator("backend_task_id", mode="before")
    @classmethod
    def normalize_empty_task_id(cls, value: object) -> object:
        return None if value == 0 else value

    @field_validator("unlinked_at", mode="before")
    @classmethod
    def normalize_unlinked_at(cls, value: object) -> object:
        return LoopItemResponse.normalize_unset_datetime(value)


class MyWorkAssignmentContextResponse(BaseModel):
    body: str
    created_by_user_name: str | None
    created_at: datetime


class MyWorkItemResponse(LoopItemResponse):
    attention_order: tuple[int, int, str] | None = None
    project_key: str
    project_name: str
    has_active_task: bool
    task_bindings: list[LoopItemTaskBindingResponse] = Field(default_factory=list)
    assignment_context: MyWorkAssignmentContextResponse | None = None


class MyWorkListResponse(BaseModel):
    items: list[MyWorkItemResponse]
    next_cursor: str | None = None


class LoopItemPageResponse(BaseModel):
    items: list[LoopItemResponse]
    task_bindings: list[LoopItemTaskBindingResponse]
    next_cursor: str | None = None


class DeliveryChatSelection(BaseModel):
    mode: Literal["all", "latest", "message_ids"]
    count: int | None = Field(default=None, ge=1, le=500)
    message_ids: list[str] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def validate_selection(self) -> "DeliveryChatSelection":
        if self.mode == "latest" and self.count is None:
            raise ValueError("count is required when mode is latest")
        if self.mode == "message_ids" and not self.message_ids:
            raise ValueError("message_ids is required when mode is message_ids")
        if self.mode != "message_ids" and self.message_ids:
            raise ValueError("message_ids is only valid when mode is message_ids")
        if self.mode != "latest" and self.count is not None:
            raise ValueError("count is only valid when mode is latest")
        return self


class DeliveryCreate(BaseModel):
    title: str = Field(default="", max_length=255)
    markdown: str = ""
    chat: dict[str, Any] | None = None
    chat_selection: DeliveryChatSelection | None = None
    source_task: LoopItemTaskBind | None = None

    @model_validator(mode="after")
    def validate_chat_source(self) -> "DeliveryCreate":
        if self.chat is not None and self.chat_selection is not None:
            raise ValueError("chat and chat_selection are mutually exclusive")
        return self


class DeliveryTextFulfillment(BaseModel):
    requirement_id: str = Field(min_length=1, max_length=64)
    kind: Literal["text"]
    text: str = Field(min_length=1, max_length=100_000)


class DeliveryFileFulfillment(BaseModel):
    requirement_id: str = Field(min_length=1, max_length=64)
    kind: Literal["file"]
    asset_ids: list[str] = Field(min_length=1, max_length=100)


class DeliveryCodeSnapshotFulfillment(BaseModel):
    requirement_id: str = Field(min_length=1, max_length=64)
    kind: Literal["code_snapshot"]
    asset_id: str = Field(min_length=1, max_length=64)
    changed_files: list[str] = Field(default_factory=list, max_length=5000)
    base_revision: str | None = Field(default=None, max_length=255)
    head_revision: str | None = Field(default=None, max_length=255)
    sha256: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")


class DeliveryGitBranchFulfillment(BaseModel):
    requirement_id: str = Field(min_length=1, max_length=64)
    kind: Literal["git_branch"]
    remote_url: str = Field(min_length=1, max_length=2000)
    branch: str = Field(min_length=1, max_length=255)
    commit_sha: str = Field(min_length=7, max_length=64)

    @field_validator("remote_url")
    @classmethod
    def validate_remote_url(cls, value: str) -> str:
        normalized = value.strip()
        if not (
            normalized.startswith(("https://", "ssh://", "git@"))
            or normalized.endswith(".git")
        ):
            raise ValueError("remote_url must identify a Git remote")
        return normalized


class DeliveryPullRequestFulfillment(BaseModel):
    requirement_id: str = Field(min_length=1, max_length=64)
    kind: Literal["pull_request"]
    provider: Literal["github", "gitlab"]
    url: str = Field(min_length=1, max_length=2000)
    number: int = Field(ge=1)
    state: Literal["draft"] = "draft"
    head_branch: str = Field(min_length=1, max_length=255)
    base_branch: str = Field(min_length=1, max_length=255)
    head_commit: str = Field(min_length=7, max_length=64)

    @field_validator("url")
    @classmethod
    def validate_pull_request_url(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized.startswith(("http://", "https://")):
            raise ValueError("pull request URL must use HTTP or HTTPS")
        return normalized


class DeliveryUrlFulfillment(BaseModel):
    requirement_id: str = Field(min_length=1, max_length=64)
    kind: Literal["url"]
    url: str = Field(min_length=1, max_length=2000)
    title: str = Field(default="", max_length=255)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized.startswith(("http://", "https://")):
            raise ValueError("URL fulfillment must use HTTP or HTTPS")
        return normalized


DeliveryFulfillment = Annotated[
    DeliveryTextFulfillment
    | DeliveryFileFulfillment
    | DeliveryCodeSnapshotFulfillment
    | DeliveryGitBranchFulfillment
    | DeliveryPullRequestFulfillment
    | DeliveryUrlFulfillment,
    Field(discriminator="kind"),
]


class DeliveryFinalize(BaseModel):
    fulfillments: list[DeliveryFulfillment] = Field(
        default_factory=list, max_length=100
    )

    @model_validator(mode="after")
    def validate_unique_requirements(self) -> "DeliveryFinalize":
        requirement_ids = [
            fulfillment.requirement_id for fulfillment in self.fulfillments
        ]
        if len(requirement_ids) != len(set(requirement_ids)):
            raise ValueError("a Delivery can fulfill each requirement only once")
        return self


class DeliveryAssetResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    kind: str
    display_name: str
    relative_path: str = Field(max_length=700)
    content_type: str | None
    size_bytes: int
    sha256: str

    @field_validator("content_type", mode="before")
    @classmethod
    def normalize_empty_content_type(cls, value: object) -> object:
        return None if value == "" else value


class DeliveryAssetAccessResponse(BaseModel):
    url: str
    expires_in_seconds: int = 900


class DeliveryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    has_notes: bool | None = None
    message_count: int | None = None

    id: str
    title: str = ""
    version: int = 1
    loop_item_id: str
    created_by_user_id: int
    source_task_binding_id: int | None
    source_task_snapshot: dict[str, Any] | None
    status: Literal["draft", "delivered"]
    created_at: datetime
    delivered_at: datetime | None
    delivery_correlation_id: str | None = None
    assets: list[DeliveryAssetResponse] = Field(default_factory=list)
    fulfillments: list[DeliveryFulfillment] = Field(default_factory=list)

    @field_validator("title", mode="before")
    @classmethod
    def normalize_unset_title(cls, value: object) -> object:
        return "" if value is None else value

    @field_validator("source_task_binding_id", mode="before")
    @classmethod
    def normalize_empty_binding_id(cls, value: object) -> object:
        return None if value in ("", 0) else value

    @field_validator("source_task_snapshot", mode="before")
    @classmethod
    def normalize_empty_snapshot(cls, value: object) -> object:
        return None if value == {} else value

    @field_validator("delivered_at", mode="before")
    @classmethod
    def normalize_delivered_at(cls, value: object) -> object:
        return LoopItemResponse.normalize_unset_datetime(value)


class DeliveryDetailResponse(DeliveryResponse):
    markdown: str
    chat: dict[str, Any] | None = None


class DeliveryListResponse(BaseModel):
    items: list[DeliveryResponse]
