"""Authenticated Wework inbox and user notification creation."""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_current_user, get_current_user_jwt_apikey_tasktoken
from app.models.user import User
from app.models.wework_notification import WeworkNotification
from app.schemas.wework_notification import (
    NotificationCreate,
    NotificationPreferences,
    NotificationPreferencesUpdate,
    NotificationView,
)
from app.services.wework_notification_preferences import (
    update_notification_preferences,
)
from app.services.wework_notifications import send_wework_notification

router = APIRouter()


def send_notification(
    values: NotificationCreate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WeworkNotification:
    return send_wework_notification(db, user_id=user.id, values=values)
