# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
WebSocket event emitter for Subscription/BackgroundExecution updates.

This module handles emitting real-time updates to connected clients
via Socket.IO when execution status changes.
"""

import json
import logging
from typing import Any, Dict, List, Optional

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.subscription import BackgroundExecution
from app.schemas.subscription import BackgroundExecutionStatus
from app.services.subscription.helpers import validate_subscription_for_read

logger = logging.getLogger(__name__)


def emit_background_execution_update(
    db: Session,
    execution: BackgroundExecution,
    status: BackgroundExecutionStatus,
    result_summary: Optional[str] = None,
    error_message: Optional[str] = None,
) -> None:
    """
    Emit background:execution_update WebSocket event to notify frontend.

    Uses sync Redis publish to Socket.IO's internal channel to avoid
    asyncio event loop conflicts in Celery workers.

    Args:
        db: Database session
        execution: The BackgroundExecution record
        status: New execution status
        result_summary: Optional result summary
        error_message: Optional error message
    """
    # Get subscription details for the payload
    subscription_name: Optional[str] = None
    subscription_display_name: Optional[str] = None
    team_name: Optional[str] = None
    task_type: Optional[str] = None

    try:
        # Subscription is stored in kinds table with kind='Subscription'
        subscription = (
            db.query(Kind)
            .filter(
                Kind.id == execution.subscription_id,
                Kind.kind == "Subscription",
            )
            .first()
        )
        if subscription:
            subscription_crd = validate_subscription_for_read(subscription.json)
            subscription_name = subscription.name
            subscription_display_name = subscription_crd.spec.displayName
            task_type = subscription_crd.spec.taskType.value

            # Get team info from teamRef
            team_ref = subscription_crd.spec.teamRef
            if team_ref:
                team = (
                    db.query(Kind)
                    .filter(
                        Kind.kind == "Team",
                        Kind.name == team_ref.name,
                        Kind.namespace == team_ref.namespace,
                    )
                    .first()
                )
                if team:
                    team_name = team.name
    except Exception as e:
        logger.warning(f"Failed to get subscription details for WS event: {e}")

    # Build payload
    is_silent = status == BackgroundExecutionStatus.COMPLETED_SILENT
    payload = {
        "execution_id": execution.id,
        "subscription_id": execution.subscription_id,
        "status": status.value,
        "is_silent": is_silent,  # Flag for silent executions
        "task_id": execution.task_id,
        "prompt": execution.prompt,
        "result_summary": result_summary or execution.result_summary,
        "error_message": error_message or execution.error_message,
        "trigger_reason": execution.trigger_reason,
        "created_at": (
            execution.created_at.isoformat() if execution.created_at else None
        ),
        "updated_at": (
            execution.updated_at.isoformat() if execution.updated_at else None
        ),
    }

    # Add optional fields
    if subscription_name:
        payload["subscription_name"] = subscription_name
    if subscription_display_name:
        payload["subscription_display_name"] = subscription_display_name
    if team_name:
        payload["team_name"] = team_name
    if task_type:
        payload["task_type"] = task_type

    # Publish to Socket.IO via sync Redis (works in Celery workers)
    try:
        import redis

        from app.core.config import settings

        # Use sync Redis client to publish to Socket.IO's internal channel
        redis_client = redis.from_url(settings.REDIS_URL, decode_responses=False)

        # Socket.IO AsyncRedisManager uses this channel format
        socketio_channel = "socketio"

        # Build Socket.IO internal message format
        socketio_message = {
            "method": "emit",
            "event": "background:execution_update",
            "data": [payload],
            "namespace": "/chat",
            "room": f"user:{execution.user_id}",
        }

        # Publish to Redis
        redis_client.publish(socketio_channel, json.dumps(socketio_message))
        redis_client.close()

        logger.debug(
            f"[WS] Published background:execution_update to Redis for execution={execution.id} "
            f"status={status.value} user_id={execution.user_id}"
        )
    except Exception as e:
        logger.error(
            f"[WS] Failed to publish background:execution_update to Redis: {e}",
            exc_info=True,
        )


def emit_subscription_binding_update(
    *,
    user_id: int,
    payload: Dict[str, Any],
) -> None:
    """Emit subscription:group_binding_updated event to a user room."""
    try:
        import redis

        from app.core.config import settings

        redis_client = redis.from_url(settings.REDIS_URL, decode_responses=False)
        socketio_message = {
            "method": "emit",
            "event": "subscription:group_binding_updated",
            "data": [payload],
            "namespace": "/chat",
            "room": f"user:{user_id}",
        }
        redis_client.publish("socketio", json.dumps(socketio_message))
        redis_client.close()
    except Exception as e:
        logger.error(
            f"[WS] Failed to publish subscription:group_binding_updated: {e}",
            exc_info=True,
        )


def emit_subscription_group_info(
    *,
    user_id: int,
    channel_id: int,
    group_name: str,
    group_conversation_id: str,
    subscription_id: Optional[int] = None,
    session_id: Optional[str] = None,
    notification_level: Optional[str] = None,
    notification_channel_ids: Optional[List[int]] = None,
    channel_binding_configs: Optional[List[Dict[str, Any]]] = None,
    channel_binding_revision: Optional[int] = None,
) -> None:
    """
    Emit subscription:group_info_received event to a user room.

    This event is triggered when group chat information is received
    from the IM platform during the binding process.

    Args:
        user_id: The user ID to emit the event to
        channel_id: The Messager channel ID
        group_name: The name of the group chat
        group_conversation_id: The group conversation ID
        subscription_id: Optional subscription ID for an existing subscription
        session_id: Optional binding attempt generation
        notification_level: Complete settings level for an existing subscription
        notification_channel_ids: Complete selected channel IDs
        channel_binding_configs: Complete binding snapshot for an existing subscription
        channel_binding_revision: Revision matching the binding snapshot
    """
    try:
        import redis

        from app.core.config import settings

        payload = {
            "channel_id": channel_id,
            "group_name": group_name,
            "group_conversation_id": group_conversation_id,
        }
        if subscription_id is not None:
            payload["subscription_id"] = subscription_id
        if session_id is not None:
            payload["session_id"] = session_id
        if subscription_id is not None and notification_level is not None:
            payload["notification_level"] = notification_level
        if subscription_id is not None and notification_channel_ids is not None:
            payload["notification_channel_ids"] = notification_channel_ids
        if subscription_id is not None and channel_binding_configs is not None:
            payload["channel_binding_configs"] = channel_binding_configs
        if subscription_id is not None and channel_binding_revision is not None:
            payload["channel_binding_revision"] = channel_binding_revision

        redis_client = redis.from_url(settings.REDIS_URL, decode_responses=False)
        socketio_message = {
            "method": "emit",
            "event": "subscription:group_info_received",
            "data": [payload],
            "namespace": "/chat",
            "room": f"user:{user_id}",
        }
        redis_client.publish("socketio", json.dumps(socketio_message))
        redis_client.close()

        logger.debug(
            f"[WS] Published subscription:group_info_received to user:{user_id} "
            f"for channel_id={channel_id}, group_name={group_name}"
        )
    except Exception as e:
        logger.error(
            f"[WS] Failed to publish subscription:group_info_received: {e}",
            exc_info=True,
        )
