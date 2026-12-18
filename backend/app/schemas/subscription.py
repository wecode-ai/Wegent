# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Subscription (订阅) CRD schemas for automated task execution.

Subscription is a CRD resource that defines scheduled or event-triggered
task executions. It replaces the previous Flow concept.
"""

from datetime import datetime
from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field, StrictBool, model_validator

from app.schemas.kind import ModelRef

SUBSCRIPTION_MIN_TIMEOUT_SECONDS = 60
SUBSCRIPTION_MAX_TIMEOUT_SECONDS = 24 * 60 * 60


class SubscriptionTaskType(str, Enum):
    """Subscription task type enumeration."""

    EXECUTION = "execution"
    COLLECTION = "collection"


class SubscriptionVisibility(str, Enum):
    """Subscription visibility enumeration."""

    PUBLIC = "public"  # Public: visible to all, can be followed
    PRIVATE = "private"  # Private: only visible to owner and invited users
    MARKET = "market"  # Market: visible to all, can be rented


class SubscriptionTriggerType(str, Enum):
    """Subscription trigger type enumeration."""

    CRON = "cron"
    INTERVAL = "interval"
    ONE_TIME = "one_time"
    EVENT = "event"


class SubscriptionEventType(str, Enum):
    """Event trigger sub-type enumeration."""

    WEBHOOK = "webhook"  # Webhook trigger
    GIT_PUSH = "git_push"  # Git push trigger
    INBOX_MESSAGE = "inbox_message"  # Inbox message trigger


class SubscriptionExecutionTargetType(str, Enum):
    """Execution target type enumeration."""

    MANAGED = "managed"
    LOCAL = "local"
    CLOUD = "cloud"
    REMOTE = "remote"


class SubscriptionExecutionTarget(BaseModel):
    """Execution target for a subscription."""

    type: SubscriptionExecutionTargetType = Field(
        SubscriptionExecutionTargetType.MANAGED,
        description="Execution target type: managed, local, cloud, or remote",
    )
    device_id: Optional[str] = Field(
        None,
        description="Device ID for local, cloud, or remote execution targets",
    )


class BackgroundExecutionStatus(str, Enum):
    """Background execution status enumeration."""

    PENDING = "PENDING"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    COMPLETED_SILENT = (
        "COMPLETED_SILENT"  # Silent completion (hidden from timeline by default)
    )
    FAILED = "FAILED"
    RETRYING = "RETRYING"
    CANCELLED = "CANCELLED"


# Trigger configuration schemas
class CronTriggerConfig(BaseModel):
    """Cron trigger configuration."""

    expression: str = Field(..., description="Cron expression (e.g., '0 9 * * *')")
    timezone: str = Field("UTC", description="Timezone for cron execution")
    workday_only: StrictBool = Field(
        False,
        description="Run only on mainland China statutory workdays, including makeup workdays",
    )


class IntervalTriggerConfig(BaseModel):
    """Interval trigger configuration."""

    value: int = Field(..., description="Interval value")
    unit: str = Field(..., description="Interval unit: 'minutes', 'hours', 'days'")

    @model_validator(mode="after")
    def validate_minimum_interval(self):
        """Validate minimum interval is at least SUBSCRIPTION_MIN_INTERVAL_MINUTES (default 15)."""
        from app.core.config import settings

        min_interval = settings.SUBSCRIPTION_MIN_INTERVAL_MINUTES
        if self.unit == "minutes" and self.value < min_interval:
            raise ValueError(f"Interval must be at least {min_interval} minutes")
        return self


class OneTimeTriggerConfig(BaseModel):
    """One-time trigger configuration."""

    execute_at: datetime = Field(
        ..., description="Specific execution time (ISO format)"
    )


class GitPushEventConfig(BaseModel):
    """Git push event configuration."""

    repository: str = Field(..., description="Repository URL or name")
    branch: Optional[str] = Field(None, description="Branch to monitor (default: all)")


class InboxMessageEventConfig(BaseModel):
    """Configuration for inbox message event triggers."""

    queue_filter: Optional[str] = Field(None, description="Optional queue name filter")


class EventTriggerConfig(BaseModel):
    """Event trigger configuration."""

    event_type: SubscriptionEventType = Field(
        ..., description="Event type: 'webhook' or 'git_push'"
    )
    git_push: Optional[GitPushEventConfig] = Field(
        None, description="Git push configuration (when event_type is 'git_push')"
    )
    inbox_message: Optional[InboxMessageEventConfig] = None


class SubscriptionTriggerConfig(BaseModel):
    """Subscription trigger configuration."""

    type: SubscriptionTriggerType = Field(..., description="Trigger type")
    cron: Optional[CronTriggerConfig] = Field(
        None, description="Cron configuration (when type is 'cron')"
    )
    interval: Optional[IntervalTriggerConfig] = Field(
        None, description="Interval configuration (when type is 'interval')"
    )
    one_time: Optional[OneTimeTriggerConfig] = Field(
        None, description="One-time configuration (when type is 'one_time')"
    )
    event: Optional[EventTriggerConfig] = Field(
        None, description="Event configuration (when type is 'event')"
    )


# Reference schemas
class SubscriptionTeamRef(BaseModel):
    """Reference to a Team (Agent)."""

    name: str
    namespace: str = "default"


class SubscriptionWorkspaceRef(BaseModel):
    """Reference to a Workspace (optional)."""

    name: str
    namespace: str = "default"


class SubscriptionKnowledgeBaseRef(BaseModel):
    """Reference to a Knowledge Base for subscription."""

    name: str = Field(..., description="Knowledge base name")
    namespace: str = Field("default", description="Knowledge base namespace")


class SubscriptionCodeWikiRef(BaseModel):
    """Reference controlled by the Code Wiki scheduled-update API."""

    id: int = Field(..., gt=0, description="Knowledge base id")
    name: str = Field(..., min_length=1, description="Kind name")
    namespace: str = Field(..., min_length=1, description="Kind namespace")
    userId: int = Field(..., gt=0, description="Kind owner id")


class SubscriptionSkillRef(BaseModel):
    """Reference to a Skill for subscription."""

    name: str = Field(..., description="Skill name")
    namespace: str = Field("default", description="Skill namespace")
    is_public: bool = Field(
        False, description="Whether this is a public skill (user_id=0)"
    )


class NotificationWebhookType(str, Enum):
    """Notification webhook type enumeration."""

    DINGTALK = "dingtalk"
    FEISHU = "feishu"
    CUSTOM = "custom"


class NotificationWebhook(BaseModel):
    """Notification webhook configuration for subscription."""

    type: NotificationWebhookType = Field(
        ..., description="Webhook type: dingtalk, feishu, or custom"
    )
    url: str = Field(..., description="Webhook URL")
    secret: Optional[str] = Field(
        None, description="Optional signing secret for webhook verification"
    )
    enabled: bool = Field(True, description="Whether this webhook is enabled")


class SourceSubscriptionRef(BaseModel):
    """Reference to source subscription for rentals."""

    id: int = Field(..., description="Source subscription ID")
    name: str = Field(..., description="Source subscription name (for display)")
    namespace: str = Field("default", description="Source subscription namespace")


# CRD spec and status
class SubscriptionSpec(BaseModel):
    """Subscription CRD specification."""

    displayName: str = Field(..., description="User-friendly display name")
    taskType: SubscriptionTaskType = Field(
        SubscriptionTaskType.COLLECTION,
        description="Task type: 'execution' or 'collection'",
    )
    visibility: SubscriptionVisibility = Field(
        SubscriptionVisibility.PRIVATE,
        description="Visibility: 'public', 'private', or 'market'. Default is private.",
    )
    trigger: SubscriptionTriggerConfig = Field(..., description="Trigger configuration")
    teamRef: SubscriptionTeamRef = Field(
        ..., description="Reference to the Team (Agent)"
    )
    workspaceRef: Optional[SubscriptionWorkspaceRef] = Field(
        None, description="Reference to the Workspace (optional)"
    )
    modelRef: Optional[ModelRef] = Field(
        None,
        description="Reference to the Model to use for execution. "
        "If not specified, uses the default model from the Team's Bot configuration.",
    )
    forceOverrideBotModel: bool = Field(
        False,
        description="Whether to force override the Bot's predefined model with modelRef",
    )
    promptTemplate: str = Field(
        ...,
        description="Prompt template with variable support ({{date}}, {{time}}, etc.)",
    )
    retryCount: int = Field(0, ge=0, le=3, description="Retry count on failure (0-3)")
    timeoutSeconds: int = Field(
        600,
        ge=SUBSCRIPTION_MIN_TIMEOUT_SECONDS,
        le=SUBSCRIPTION_MAX_TIMEOUT_SECONDS,
        description="Execution timeout in seconds (60-86400, default: 600)",
    )
    enabled: bool = Field(True, description="Whether the subscription is enabled")
    executionTarget: SubscriptionExecutionTarget = Field(
        default_factory=SubscriptionExecutionTarget,
        description="Execution target configuration",
    )
    description: Optional[str] = Field(None, description="Subscription description")
    # History preservation settings
    preserveHistory: bool = Field(
        False,
        description="Whether to preserve conversation history across executions. "
        "When enabled, the subscription will reuse the same task for all executions, "
        "allowing AI to see previous conversation context.",
    )
    historyMessageCount: int = Field(
        10,
        ge=0,
        le=50,
        description="Number of recent messages to include as context (0-50, default: 10). "
        "Only effective when preserveHistory is enabled.",
    )
    # Market rental reference
    sourceSubscriptionRef: Optional[SourceSubscriptionRef] = Field(
        None,
        description="Reference to source subscription (for rentals). "
        "When set, this subscription is a rental instance.",
    )
    # Knowledge base references
    knowledgeBaseRefs: Optional[List[SubscriptionKnowledgeBaseRef]] = Field(
        None,
        description="Knowledge bases to bind to this subscription. "
        "AI will have access to these knowledge bases during execution.",
    )
    codeWikiRef: Optional[SubscriptionCodeWikiRef] = Field(
        None,
        description="Internal Code Wiki plan; generic subscription actions reject it.",
    )
    # Notification webhooks
    notificationWebhooks: Optional[List[NotificationWebhook]] = Field(
        None,
        description="Notification webhooks to send execution results to. "
        "Supports DingTalk, Feishu, and custom webhooks.",
    )
    # Skill references
    skillRefs: Optional[List[SubscriptionSkillRef]] = Field(
        None,
        description="Skills to bind to this subscription. "
        "AI will have access to these skills during execution.",
    )


class SubscriptionStatus(BaseModel):
    """Subscription CRD status."""

    state: str = Field(
        "Available", description="Subscription state: 'Available', 'Unavailable'"
    )
    lastExecutionTime: Optional[datetime] = Field(
        None, description="Last execution timestamp"
    )
    lastExecutionStatus: Optional[BackgroundExecutionStatus] = Field(
        None, description="Last execution status"
    )
    nextExecutionTime: Optional[datetime] = Field(
        None, description="Next scheduled execution time"
    )
    webhookUrl: Optional[str] = Field(
        None, description="Webhook URL (for event-webhook subscriptions)"
    )
    executionCount: int = Field(0, description="Total execution count")
    successCount: int = Field(0, description="Successful execution count")
    failureCount: int = Field(0, description="Failed execution count")


class SubscriptionMetadata(BaseModel):
    """Subscription CRD metadata."""

    name: str
    namespace: str = "default"
    displayName: Optional[str] = None
    labels: Optional[Dict[str, str]] = None


class Subscription(BaseModel):
    """Subscription CRD."""

    apiVersion: str = "agent.wecode.io/v1"
    kind: str = "Subscription"
    metadata: SubscriptionMetadata
    spec: SubscriptionSpec
    status: Optional[SubscriptionStatus] = None


class SubscriptionList(BaseModel):
    """Subscription list."""

    apiVersion: str = "agent.wecode.io/v1"
    kind: str = "SubscriptionList"
    items: List[Subscription]


# API Request/Response schemas
class SubscriptionBase(BaseModel):
    """Base Subscription model for API."""

    name: Optional[str] = Field(None, description="Subscription unique identifier")
    display_name: str = Field(..., description="Display name")
    description: Optional[str] = Field(None, description="Subscription description")
    task_type: SubscriptionTaskType = Field(
        SubscriptionTaskType.COLLECTION, description="Task type"
    )
    visibility: SubscriptionVisibility = Field(
        SubscriptionVisibility.PRIVATE,
        description="Visibility: 'public', 'private', or 'market'. Default is private.",
    )
    trigger_type: SubscriptionTriggerType = Field(..., description="Trigger type")
    trigger_config: Dict[str, Any] = Field(..., description="Trigger configuration")
    team_id: int = Field(..., description="Team (Agent) ID")
    workspace_id: Optional[int] = Field(None, description="Workspace ID (optional)")
    # Git repository fields (alternative to workspace_id)
    git_repo: Optional[str] = Field(
        None, description="Git repository (e.g., 'owner/repo')"
    )
    git_repo_id: Optional[int] = Field(None, description="Git repository ID")
    git_domain: Optional[str] = Field(
        None, description="Git domain (e.g., 'github.com')"
    )
    branch_name: Optional[str] = Field(None, description="Git branch name")
    # Model reference fields
    model_ref: Optional[Dict[str, str]] = Field(
        None,
        description="Model reference with 'name' and 'namespace' fields. "
        "If not specified, uses the default model from the Team's Bot configuration.",
    )
    force_override_bot_model: bool = Field(
        False,
        description="Whether to force override the Bot's predefined model with model_ref",
    )
    prompt_template: str = Field(..., description="Prompt template")
    retry_count: int = Field(0, ge=0, le=3, description="Retry count (0-3)")
    timeout_seconds: int = Field(
        600,
        ge=SUBSCRIPTION_MIN_TIMEOUT_SECONDS,
        le=SUBSCRIPTION_MAX_TIMEOUT_SECONDS,
        description="Execution timeout (60-86400s)",
    )
    enabled: bool = Field(True, description="Whether enabled")
    execution_target: SubscriptionExecutionTarget = Field(
        default_factory=SubscriptionExecutionTarget,
        description="Execution target configuration",
    )
    # History preservation settings
    preserve_history: bool = Field(
        False,
        description="Whether to preserve conversation history across executions",
    )
    history_message_count: int = Field(
        10,
        ge=0,
        le=50,
        description="Number of recent messages to include as context (0-50)",
    )
    # Knowledge base references
    knowledge_base_refs: Optional[List[SubscriptionKnowledgeBaseRef]] = Field(
        None,
        description="Knowledge bases to bind to this subscription. "
        "AI will have access to these knowledge bases during execution.",
    )
    # Notification webhooks
    notification_webhooks: Optional[List[NotificationWebhook]] = Field(
        None,
        description="Notification webhooks to send execution results to. "
        "Supports DingTalk, Feishu, and custom webhooks.",
    )
    # Skill references
    skill_refs: Optional[List[SubscriptionSkillRef]] = Field(
        None,
        description="Skills to bind to this subscription. "
        "AI will have access to these skills during execution.",
    )
    market_whitelist_user_ids: Optional[List[int]] = Field(
        None,
        description="User IDs allowed to discover and rent this market subscription. "
        "If empty or omitted, all users can discover and rent it.",
    )


class SubscriptionCreate(SubscriptionBase):
    """Subscription creation model."""

    namespace: str = Field("default", description="Namespace")
    # Expiration settings
    expires_at: Optional[datetime] = Field(
        None, description="Expiration timestamp (ISO format)"
    )


class SubscriptionUpdate(BaseModel):
    """Subscription update model."""

    display_name: Optional[str] = None
    description: Optional[str] = None
    task_type: Optional[SubscriptionTaskType] = None
    visibility: Optional[SubscriptionVisibility] = None
    trigger_type: Optional[SubscriptionTriggerType] = None
    trigger_config: Optional[Dict[str, Any]] = None
    team_id: Optional[int] = None
    workspace_id: Optional[int] = None
    # Git repository fields (alternative to workspace_id)
    git_repo: Optional[str] = None
    git_repo_id: Optional[int] = None
    git_domain: Optional[str] = None
    branch_name: Optional[str] = None
    # Model reference fields
    model_ref: Optional[Dict[str, str]] = None
    force_override_bot_model: Optional[bool] = None
    prompt_template: Optional[str] = None
    retry_count: Optional[int] = Field(None, ge=0, le=3)
    timeout_seconds: Optional[int] = Field(
        None,
        ge=SUBSCRIPTION_MIN_TIMEOUT_SECONDS,
        le=SUBSCRIPTION_MAX_TIMEOUT_SECONDS,
    )
    enabled: Optional[bool] = None
    execution_target: Optional[SubscriptionExecutionTarget] = None
    # History preservation settings
    preserve_history: Optional[bool] = None
    history_message_count: Optional[int] = Field(None, ge=0, le=50)
    # Knowledge base references
    knowledge_base_refs: Optional[List[SubscriptionKnowledgeBaseRef]] = None
    # Notification webhooks
    notification_webhooks: Optional[List[NotificationWebhook]] = None
    # Skill references
    skill_refs: Optional[List[SubscriptionSkillRef]] = None
    # Market whitelist
    market_whitelist_user_ids: Optional[List[int]] = None
    # Expiration settings
    expires_at: Optional[datetime] = Field(
        None, description="Expiration timestamp (ISO format)"
    )


class SubscriptionInDB(SubscriptionBase):
    """Database Subscription model."""

    id: int
    code_wiki_id: Optional[int] = Field(
        None, description="Code Wiki id when this row is a scheduled-update plan"
    )
    user_id: int
    namespace: str = "default"
    webhook_url: Optional[str] = None
    webhook_secret: Optional[str] = None
    last_execution_time: Optional[datetime] = None
    last_execution_status: Optional[str] = None
    last_execution_message: Optional[str] = None
    next_execution_time: Optional[datetime] = None
    execution_count: int = 0
    success_count: int = 0
    failure_count: int = 0
    # Bound task ID for history preservation
    bound_task_id: Optional[int] = None
    # Visibility and follow-related fields
    followers_count: int = Field(0, description="Number of followers")
    is_following: bool = Field(False, description="Whether current user is following")
    owner_username: Optional[str] = Field(None, description="Owner's username")
    # Market rental fields
    is_rental: bool = Field(False, description="Whether this is a rental subscription")
    source_subscription_id: Optional[int] = Field(
        None, description="Source subscription ID (for rentals)"
    )
    source_subscription_name: Optional[str] = Field(
        None, description="Source subscription name (for rentals)"
    )
    source_subscription_display_name: Optional[str] = Field(
        None, description="Source subscription display name (for rentals)"
    )
    source_owner_username: Optional[str] = Field(
        None, description="Source subscription owner username (for rentals)"
    )
    rental_count: int = Field(
        0, description="Number of rentals (for market subscriptions)"
    )
    # Trigger config validation status
    trigger_config_valid: bool = Field(
        True, description="Whether the trigger configuration is valid"
    )
    trigger_config_error: Optional[str] = Field(
        None, description="Error message if trigger config is invalid"
    )
    # Expiration fields
    expires_at: Optional[datetime] = Field(
        None, description="Calculated expiration timestamp"
    )
    is_expired: bool = Field(False, description="Whether the subscription has expired")
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class SubscriptionListResponse(BaseModel):
    """Subscription list response."""

    total: int
    items: List[SubscriptionInDB]
    invalid_schedule_count: int = Field(
        0, description="Number of subscriptions with invalid schedule configuration"
    )


# Background Execution schemas
class BackgroundExecutionBase(BaseModel):
    """Base Background Execution model."""

    subscription_id: int
    trigger_type: str = Field(..., description="What triggered this execution")
    trigger_reason: Optional[str] = Field(
        None, description="Human-readable trigger reason"
    )
    prompt: str = Field(..., description="Resolved prompt (with variables substituted)")


class BackgroundExecutionCreate(BackgroundExecutionBase):
    """Background Execution creation model."""

    task_id: Optional[int] = Field(None, description="Associated Task ID")


class BackgroundExecutionInDB(BackgroundExecutionBase):
    """Database Background Execution model."""

    id: int
    user_id: int
    task_id: Optional[int] = None
    status: BackgroundExecutionStatus = BackgroundExecutionStatus.PENDING
    result_summary: Optional[str] = None
    error_message: Optional[str] = None
    retry_attempt: int = 0
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime
    # Joined fields for display
    subscription_name: Optional[str] = None
    subscription_display_name: Optional[str] = None
    team_name: Optional[str] = None
    task_type: Optional[str] = None
    # Permission field - indicates if current user can delete this execution
    can_delete: bool = Field(
        False,
        description="Whether the current user can delete this execution. "
        "Only the subscription owner can delete executions.",
    )
    prompt_truncated: bool = Field(
        False, description="Whether prompt was cut short for a list preview."
    )
    result_summary_truncated: bool = Field(
        False, description="Whether result_summary was cut short for a list preview."
    )

    class Config:
        from_attributes = True


class BackgroundExecutionDetail(BackgroundExecutionInDB):
    """Detailed Background Execution with task info."""

    task_detail: Optional[Dict[str, Any]] = None


class BackgroundExecutionListResponse(BaseModel):
    """Background Execution list response (timeline)."""

    total: int
    items: List[BackgroundExecutionInDB]


# Timeline filter schemas
class SubscriptionTimelineFilter(BaseModel):
    """Filter options for subscription timeline."""

    time_range: Optional[str] = Field(
        "7d", description="Time range: 'today', '7d', '30d', 'custom'"
    )
    start_date: Optional[datetime] = None
    end_date: Optional[datetime] = None
    status: Optional[List[BackgroundExecutionStatus]] = None
    subscription_ids: Optional[List[int]] = None
    team_ids: Optional[List[int]] = None
    task_types: Optional[List[SubscriptionTaskType]] = None


# Subscription Trigger Payload for AI Response
class SubscriptionTriggerPayload(BaseModel):
    """
    Payload for triggering AI response in Subscription tasks.

    This replaces the inline FlowPayload class in subscription_tasks.py to follow
    DRY principles and proper software engineering practices.
    """

    force_override_bot_model: Optional[str] = None
    enable_clarification: bool = False
    enable_deep_thinking: bool = True
    is_group_chat: bool = False
    enable_web_search: bool = False
    search_engine: Optional[str] = None
    preload_skills: Optional[List[str]] = None


# ========== Subscription Follow/Visibility Schemas ==========


class FollowType(str, Enum):
    """Follow type enumeration."""

    DIRECT = "direct"
    INVITED = "invited"


class InvitationStatus(str, Enum):
    """Invitation status enumeration."""

    PENDING = "pending"
    ACCEPTED = "accepted"
    REJECTED = "rejected"


class SubscriptionFollowBase(BaseModel):
    """Base schema for subscription follow."""

    subscription_id: int
    follower_user_id: int
    follow_type: FollowType = FollowType.DIRECT


class SubscriptionFollowInDB(SubscriptionFollowBase):
    """Subscription follow record in database."""

    id: int
    invited_by_user_id: Optional[int] = None
    invitation_status: InvitationStatus = InvitationStatus.PENDING
    invited_at: Optional[datetime] = None
    responded_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime
    # Enriched fields
    subscription_name: Optional[str] = None
    subscription_display_name: Optional[str] = None
    follower_username: Optional[str] = None
    invited_by_username: Optional[str] = None

    class Config:
        from_attributes = True


class SubscriptionFollowerResponse(BaseModel):
    """Response for listing followers of a subscription."""

    user_id: int
    username: str
    follow_type: FollowType
    followed_at: datetime


class SubscriptionFollowersListResponse(BaseModel):
    """Response for listing followers with pagination."""

    total: int
    items: List[SubscriptionFollowerResponse]


class FollowingSubscriptionResponse(BaseModel):
    """Response for subscriptions a user follows."""

    subscription: SubscriptionInDB
    follow_type: FollowType
    followed_at: datetime


class FollowingSubscriptionsListResponse(BaseModel):
    """Response for listing followed subscriptions with pagination."""

    total: int
    items: List[FollowingSubscriptionResponse]


class InviteUserRequest(BaseModel):
    """Request to invite a user to follow a subscription."""

    user_id: Optional[int] = Field(None, description="User ID to invite")
    email: Optional[str] = Field(
        None, description="Email to invite (alternative to user_id)"
    )


class InviteNamespaceRequest(BaseModel):
    """Request to invite a namespace (group) to follow a subscription."""

    namespace_id: int = Field(..., description="Namespace ID to invite")


class SubscriptionInvitationResponse(BaseModel):
    """Response for a subscription invitation."""

    id: int
    subscription_id: int
    subscription_name: str
    subscription_display_name: str
    invited_by_user_id: int
    invited_by_username: str
    invitation_status: InvitationStatus
    invited_at: datetime
    owner_username: str


class SubscriptionInvitationsListResponse(BaseModel):
    """Response for listing invitations."""

    total: int
    items: List[SubscriptionInvitationResponse]


class DiscoverSubscriptionResponse(BaseModel):
    """Response for a subscription in the discover list."""

    id: int
    name: str
    display_name: str
    description: Optional[str] = None
    task_type: SubscriptionTaskType
    owner_user_id: int
    owner_username: str
    followers_count: int
    is_following: bool
    created_at: datetime
    updated_at: datetime


class DiscoverSubscriptionsListResponse(BaseModel):
    """Response for the discover subscriptions list."""

    total: int
    items: List[DiscoverSubscriptionResponse]


# ========== Market/Rental Schemas ==========


class MarketSubscriptionDetail(BaseModel):
    """Market subscription detail (hides sensitive information)."""

    id: int = Field(..., description="Subscription ID")
    name: str = Field(..., description="Subscription name")
    display_name: str = Field(..., description="Display name")
    description: Optional[str] = Field(None, description="Subscription description")
    task_type: SubscriptionTaskType = Field(..., description="Task type")
    trigger_type: SubscriptionTriggerType = Field(..., description="Trigger type")
    trigger_description: str = Field(
        ..., description="Human-readable trigger description"
    )
    owner_user_id: int = Field(..., description="Owner user ID")
    owner_username: str = Field(..., description="Owner username")
    rental_count: int = Field(0, description="Number of rentals")
    is_rented: bool = Field(False, description="Whether current user has rented this")
    created_at: datetime
    updated_at: datetime
    # Note: Does not include prompt_template, team_ref, workspace_ref


class MarketSubscriptionsListResponse(BaseModel):
    """Response for market subscriptions list."""

    total: int
    items: List[MarketSubscriptionDetail]


class RentSubscriptionRequest(BaseModel):
    """Request to rent a market subscription."""

    name: str = Field(..., description="Rental subscription name (unique identifier)")
    display_name: str = Field(..., description="Display name for the rental")
    trigger_type: SubscriptionTriggerType = Field(..., description="Trigger type")
    trigger_config: Dict[str, Any] = Field(..., description="Trigger configuration")
    model_ref: Optional[Dict[str, str]] = Field(
        None, description="Optional model reference (name, namespace)"
    )


class RentalSubscriptionResponse(BaseModel):
    """Response for a rental subscription."""

    id: int = Field(..., description="Rental subscription ID")
    name: str = Field(..., description="Rental subscription name")
    display_name: str = Field(..., description="Display name")
    namespace: str = Field("default", description="Namespace")
    source_subscription_id: int = Field(..., description="Source subscription ID")
    source_subscription_name: str = Field(..., description="Source subscription name")
    source_subscription_display_name: str = Field(
        ..., description="Source subscription display name"
    )
    source_owner_user_id: int = Field(..., description="Source owner user ID")
    source_owner_username: str = Field(..., description="Source owner username")
    trigger_type: SubscriptionTriggerType = Field(..., description="Trigger type")
    trigger_config: Dict[str, Any] = Field(..., description="Trigger configuration")
    model_ref: Optional[Dict[str, str]] = Field(None, description="Model reference")
    enabled: bool = Field(True, description="Whether enabled")
    last_execution_time: Optional[datetime] = Field(
        None, description="Last execution time"
    )
    last_execution_status: Optional[str] = Field(
        None, description="Last execution status"
    )
    next_execution_time: Optional[datetime] = Field(
        None, description="Next execution time"
    )
    execution_count: int = Field(0, description="Execution count")
    created_at: datetime
    updated_at: datetime


class RentalSubscriptionsListResponse(BaseModel):
    """Response for rental subscriptions list."""

    total: int
    items: List[RentalSubscriptionResponse]


class RentalCountResponse(BaseModel):
    """Response for rental count."""

    subscription_id: int
    rental_count: int


# ========== Notification Level Schemas ==========


class NotificationLevel(str, Enum):
    """Notification level enumeration for subscription followers."""

    SILENT = "silent"  # Execute but mark as COMPLETED_SILENT, hidden from timeline
    DEFAULT = "default"  # Normal behavior, shows in Feed timeline
    NOTIFY = "notify"  # Send notification via Messager channels


class SubscriptionFollowConfig(BaseModel):
    """Configuration for subscription follow notification settings."""

    notification_level: NotificationLevel = Field(
        NotificationLevel.DEFAULT, description="Notification level for this follow"
    )
    notification_channel_ids: Optional[List[int]] = Field(
        None, description="Messager channel IDs for notify level"
    )
    notification_settings_revision: int = Field(
        0, description="Revision of this follower's notification settings"
    )


class FollowSubscriptionRequest(BaseModel):
    """Request to follow a subscription with optional notification settings."""

    notification_level: Optional[NotificationLevel] = Field(
        None, description="Notification level (default: 'default')"
    )
    notification_channel_ids: Optional[List[int]] = Field(
        None, description="Messager channel IDs for notify level"
    )


class UpdateFollowSettingsRequest(BaseModel):
    """Request to update follow notification settings."""

    notification_level: NotificationLevel = Field(..., description="Notification level")
    notification_channel_ids: Optional[List[int]] = Field(
        None, description="Messager channel IDs for notify level"
    )
    expected_notification_settings_revision: Optional[int] = Field(
        None,
        description="Notification settings revision used to detect stale snapshots",
    )


class NotificationChannelInfo(BaseModel):
    """Information about a notification channel (Messager)."""

    id: int = Field(..., description="Messager Kind ID")
    name: str = Field(..., description="Channel display name")
    channel_type: str = Field(..., description="Channel type (dingtalk, feishu, etc.)")
    is_bound: bool = Field(False, description="Whether user has bound to this channel")


class NotificationChannelBindingConfig(BaseModel):
    """Developer binding preferences for a notification channel."""

    channel_id: int = Field(..., description="Messager channel ID")
    bind_private: bool = Field(
        True, description="Whether notifications should be delivered to private chat"
    )
    bind_group: bool = Field(
        False,
        description="Whether notifications should be delivered to bound group chat",
    )
    group_conversation_id: Optional[str] = Field(
        None, description="Bound group conversation ID for group delivery"
    )
    group_name: Optional[str] = Field(None, description="Name of the bound group chat")


class FollowSettingsResponse(BaseModel):
    """Response for follow notification settings."""

    notification_level: NotificationLevel = Field(
        NotificationLevel.DEFAULT, description="Current notification level"
    )
    notification_channel_ids: List[int] = Field(
        default_factory=list, description="Selected channel IDs"
    )
    notification_channels: List[NotificationChannelInfo] = Field(
        default_factory=list, description="Selected channels info"
    )
    available_channels: List[NotificationChannelInfo] = Field(
        default_factory=list, description="All available Messager channels"
    )
    notification_settings_revision: int = Field(
        0, description="Current notification settings revision"
    )


class DeveloperNotificationSettingsResponse(BaseModel):
    """Response for developer notification settings."""

    notification_level: NotificationLevel = Field(
        ..., description="Current notification level"
    )
    notification_channel_ids: List[int] = Field(
        default_factory=list, description="List of selected Messager channel IDs"
    )
    available_channels: List[NotificationChannelInfo] = Field(
        default_factory=list,
        description="List of available Messager channels with binding status",
    )
    channel_binding_configs: List[NotificationChannelBindingConfig] = Field(
        default_factory=list,
        description="Per-channel binding preferences for private/group delivery",
    )
    channel_binding_revision: int = Field(
        0,
        description="Revision of the channel binding snapshot",
    )


class DeveloperNotificationSettingsUpdateRequest(BaseModel):
    """Request to update developer notification settings."""

    notification_level: NotificationLevel = Field(..., description="Notification level")
    notification_channel_ids: Optional[List[int]] = Field(
        default=None, description="List of Messager channel IDs for notifications"
    )
    channel_binding_configs: Optional[List[NotificationChannelBindingConfig]] = Field(
        default=None,
        description="Per-channel binding preferences for private/group delivery",
    )
    expected_channel_binding_revision: Optional[int] = Field(
        default=None,
        description="Channel binding revision used to detect stale form snapshots",
    )


class DeveloperBindingSessionStartRequest(BaseModel):
    """Request to start a developer notification binding session."""

    channel_id: int = Field(..., description="Messager channel ID")
    bind_private: bool = Field(
        True, description="Whether private binding should be completed"
    )
    bind_group: bool = Field(
        False, description="Whether group binding should be completed"
    )


class DeveloperBindingSessionCancelRequest(BaseModel):
    """Request to cancel a developer notification binding session."""

    channel_id: int = Field(..., description="Messager channel ID")
    session_id: Optional[str] = Field(
        None, description="Binding attempt generation being cancelled"
    )
    clear_group_binding: bool = Field(
        False,
        description="Whether to disable and clear the persisted group binding",
    )


class DeveloperBindingSessionResponse(BaseModel):
    """Response for developer notification binding session status."""

    status: str = Field(..., description="waiting/cancelled")
    subscription_id: Optional[int] = Field(
        None, description="Subscription ID (None for new subscriptions)"
    )
    channel_id: int = Field(..., description="Messager channel ID")
    bind_private: Optional[bool] = Field(
        None, description="Whether private binding is required"
    )
    bind_group: Optional[bool] = Field(
        None, description="Whether group binding is required"
    )
    session_id: Optional[str] = Field(
        None, description="Binding attempt generation for event correlation"
    )
    applied: Optional[bool] = Field(
        None, description="Whether a cancellation controlled the current attempt"
    )
    channel_binding_revision: Optional[int] = Field(
        None, description="Current channel binding revision after the operation"
    )
    channel_binding_configs: List[NotificationChannelBindingConfig] = Field(
        default_factory=list,
        description="Complete current per-channel binding snapshot",
    )
    notification_level: Optional[NotificationLevel] = Field(
        None, description="Current developer notification level"
    )
    notification_channel_ids: List[int] = Field(
        default_factory=list,
        description="Complete current notification channel selection",
    )


class IMChannelBinding(BaseModel):
    """IM channel binding information in user preferences."""

    channel_type: str = Field(..., description="Channel type (dingtalk, feishu, etc.)")
    sender_id: str = Field(..., description="Sender ID in the IM platform")
    sender_staff_id: Optional[str] = Field(
        None, description="Staff ID (for enterprise channels)"
    )
    last_conversation_id: Optional[str] = Field(
        None, description="Last conversation/task ID"
    )
    last_active_at: Optional[str] = Field(
        None, description="Last activity timestamp (ISO format)"
    )
