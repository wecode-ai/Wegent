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
from typing import Dict, List, Optional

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
