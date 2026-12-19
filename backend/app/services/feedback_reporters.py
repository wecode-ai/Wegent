# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Limit feedback submission independently of project membership."""

from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from app.models.delivery import CloudProject
from app.schemas.feedback import FeedbackReporters
from app.services.cloud_project_visibility import readable_workspace_ids
from app.services.collaboration_permissions import collaboration_permission_service


def require_feedback_reporter(db: Session, project: CloudProject, user_id: int) -> bool:
    """Check submission rights and return whether normal Issue creation is allowed."""
    decision, _ = collaboration_permission_service.check_project(
        db, user_id, "edit", project.id, include_sources=False
    )
    if decision.allowed:
        return True
    scope = FeedbackReporters.model_validate(
        (project.metadata_json or {}).get("feedback_reporters", {})
    )
    if scope.mode == "authenticated":
        return False
    if scope.mode == "selected":
        if user_id in scope.user_ids:
            return False
        if scope.workspace_ids:
            visible = readable_workspace_ids(user_id).subquery()
            if (
                db.query(visible.c.id)
                .filter(visible.c.id.in_([int(key) for key in scope.workspace_ids]))
                .first()
            ):
                return False
    raise HTTPException(status.HTTP_403_FORBIDDEN, "Feedback submission is restricted")
