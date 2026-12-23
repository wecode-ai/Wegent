# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
API endpoints for Subscription (订阅) module.

This module provides REST API endpoints for managing Subscription configurations
and their background executions.
"""

import hashlib
import hmac
import logging
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.user import User
from app.schemas.subscription import (
    BackgroundExecutionInDB,
    BackgroundExecutionListResponse,
    BackgroundExecutionStatus,
    DiscoverSubscriptionsListResponse,
    SubscriptionCreate,
    SubscriptionInDB,
    SubscriptionUpdate,
)
from app.services.subscription import subscription_service
from app.services.subscription.follow_service import subscription_follow_service
from app.services.subscription.helpers import validate_subscription_for_read

logger = logging.getLogger(__name__)

router = APIRouter()


# ========== Subscription Configuration Endpoints ==========


def create_subscription(
    subscription_in: SubscriptionCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Create a new Subscription configuration.

    The Subscription will be created with the specified trigger configuration and
    associated with the given Team (Agent).
    """
    return subscription_service.create_subscription(
        db=db,
        subscription_in=subscription_in,
        user_id=current_user.id,
    )


# ========== Discover Endpoint ==========
# NOTE: This static route MUST be defined before /{subscription_id} dynamic routes


def discover_subscriptions(
    sort_by: str = Query("popularity", description="Sort by: 'popularity' or 'recent'"),
    search: Optional[str] = Query(None, description="Search query"),
    page: int = Query(1, ge=1, description="Page number"),
    limit: int = Query(50, ge=1, le=100, description="Items per page"),
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Discover public subscriptions.

    Returns a list of public subscriptions that can be followed.
    Can be sorted by popularity (follower count) or recency.
    """
    skip = (page - 1) * limit
    return subscription_follow_service.discover_subscriptions(
        db=db,
        user_id=current_user.id,
        sort_by=sort_by,
        search=search,
        skip=skip,
        limit=limit,
    )


# ========== Execution History Endpoints (Timeline) ==========
# NOTE: These static routes MUST be defined before /{subscription_id} dynamic routes


def list_executions(
    page: int = Query(1, ge=1, description="Page number"),
    limit: int = Query(50, ge=1, le=100, description="Items per page"),
    subscription_id: Optional[int] = Query(
        None, description="Filter by subscription ID"
    ),
    status: Optional[List[BackgroundExecutionStatus]] = Query(
        None, description="Filter by execution status"
    ),
    start_date: Optional[datetime] = Query(None, description="Filter by start date"),
    end_date: Optional[datetime] = Query(None, description="Filter by end date"),
    include_silent: bool = Query(
        False, description="Include silent executions (COMPLETED_SILENT)"
    ),
    preview_chars: Optional[int] = Query(
        None,
        ge=200,
        le=20000,
        description="Cut prompt and result_summary of the caller's own executions "
        "to this many characters and set the truncated flags. Omit to return full "
        "content.",
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    List background execution history (timeline view).

    Returns paginated list of execution records sorted by creation time (newest first).
    Supports filtering by subscription, status, and date range.

    By default, silent executions (COMPLETED_SILENT) are excluded. Set include_silent=True
    to include them in the results.

    When preview_chars is set, prompt and result_summary of the caller's own
    executions are cut to that many characters and the matching *_truncated flags
    are set, so the timeline can load the full execution on demand. Executions of
    followed or public subscriptions are returned whole.
    """
    skip = (page - 1) * limit

    items, total = subscription_service.list_executions(
        db=db,
        user_id=current_user.id,
        skip=skip,
        limit=limit,
        subscription_id=subscription_id,
        status=status,
        start_date=start_date,
        end_date=end_date,
        include_silent=include_silent,
        preview_chars=preview_chars,
    )

    return BackgroundExecutionListResponse(total=total, items=items)


def get_execution(
    execution_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Get a specific background execution by ID.

    Returns detailed information about the execution including the resolved prompt
    and any result/error messages.
    """
    return subscription_service.get_execution(
        db=db,
        execution_id=execution_id,
        user_id=current_user.id,
    )


def cancel_execution(
    execution_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Cancel a running or pending background execution.

    This endpoint allows users to manually stop an execution that is in PENDING
    or RUNNING state. Executions in terminal states (COMPLETED, FAILED, CANCELLED)
    cannot be cancelled.

    Returns the updated execution record with CANCELLED status.
    """
    return subscription_service.cancel_execution(
        db=db,
        execution_id=execution_id,
        user_id=current_user.id,
    )


def delete_execution(
    execution_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Delete a background execution record.

    This endpoint allows users to delete an execution record from the timeline.
    Only executions in terminal states (COMPLETED, FAILED, CANCELLED) can be deleted.
    Running or pending executions must be cancelled first.
    """
    subscription_service.delete_execution(
        db=db,
        execution_id=execution_id,
        user_id=current_user.id,
    )


# ========== Webhook Trigger Endpoint ==========


# ========== Subscription CRUD with Dynamic ID ==========
# NOTE: Dynamic routes MUST come after static routes like /executions


def get_subscription(
    subscription_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Get a specific Subscription configuration by ID.
    """
    return subscription_service.get_subscription(
        db=db,
        subscription_id=subscription_id,
        user_id=current_user.id,
    )


def update_subscription(
    subscription_id: int,
    subscription_in: SubscriptionUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Update an existing Subscription configuration.

    Any fields not provided will retain their current values.
    """
    return subscription_service.update_subscription(
        db=db,
        subscription_id=subscription_id,
        subscription_in=subscription_in,
        user_id=current_user.id,
    )


def delete_subscription(
    subscription_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Delete a Subscription configuration (soft delete).

    The Subscription will be marked as inactive and disabled.
    """
    subscription_service.delete_subscription(
        db=db,
        subscription_id=subscription_id,
        user_id=current_user.id,
    )


def toggle_subscription(
    subscription_id: int,
    enabled: bool = Query(..., description="Enable or disable the subscription"),
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
):
    """
    Enable or disable a Subscription.

    When enabled, scheduled subscriptions will resume executing according to their
    trigger configuration. When disabled, no new executions will be triggered.
    """
    return subscription_service.toggle_subscription(
        db=db,
        subscription_id=subscription_id,
        user_id=current_user.id,
        enabled=enabled,
    )


# ========== Preview Confirmation Endpoint ==========
