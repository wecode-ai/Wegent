# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Create idempotent Wework feedback items in the configured project."""

from __future__ import annotations

from fastapi import HTTPException, UploadFile, status
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.delivery import CloudProject, LoopItem, loop_datetime_is_unset
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.delivery import LoopItemCreate
from app.schemas.feedback import FeedbackCreate, FeedbackResponse
from app.services.cloud_projects.access import require_cloud_project_role
from app.services.feedback_reporters import require_feedback_reporter
from app.services.loop_items.external_provider import external_loop_item_provider
from app.services.loop_items.provider_router import loop_item_provider_router
from app.services.loop_items.service import loop_item_service

CHANNEL_ERROR = "反馈通道异常，请联系开发者"
EXTERNAL_PROVIDERS = {"github", "gitlab"}


class FeedbackService:
    def submit(
        self,
        db: Session,
        values: FeedbackCreate,
        bundle: UploadFile | None,
        expected_project_id: str | None = None,
        *,
        reporter: User | None = None,
    ) -> FeedbackResponse:
        project, user = self._configured_project_and_user(db, reporter)
        if expected_project_id is not None and str(project.id) != expected_project_id:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "The feedback destination changed"
            )
        can_edit = (
            require_feedback_reporter(db, project, user.id)
            if reporter is not None and project.task_provider == "local"
            else False
        )
        existing = self._find_existing(db, project, user.id, values.report_id)
        duplicate = existing is not None
        if existing is not None:
            item_id, internal_item = existing
        else:
            if reporter is None and project.task_provider == "local":
                # Anonymous reports use the original project creator permissions.
                require_cloud_project_role(db, project.id, user.id, BaseRole.Developer)
                can_edit = True
            item_id, internal_item = self._create_item(
                db, project, user, values, can_edit
            )

        if bundle is not None:
            self._ensure_bundle(
                db, project, item_id, internal_item, user.id, values.report_id, bundle
            )
        return FeedbackResponse(
            report_id=values.report_id,
            project_id=str(project.id),
            item_id=item_id,
            duplicate=duplicate,
        )

    def destination(self, db: Session) -> str | None:
        if not settings.WEWORK_FEEDBACK_PROJECT_ID.strip():
            return None
        project, _ = self._configured_project_and_user(db)
        return str(project.id)

    @staticmethod
    def _create_item(
        db: Session,
        project: CloudProject,
        user: User,
        values: FeedbackCreate,
        can_edit: bool,
    ) -> tuple[str, LoopItem | None]:
        if project.task_provider == "local":
            item = loop_item_service.create_feedback(
                db,
                project,
                user.id,
                values.title,
                FeedbackService._description(values),
                values.report_id,
                can_edit=can_edit,
            )
            return item.id, item

        created = loop_item_provider_router.create(
            db,
            project,
            user,
            LoopItemCreate(
                title=values.title,
                description=FeedbackService._description(values),
                tags=["feedback", "wework"],
            ),
        )
        return str(created.values["id"]), created.internal_item

    @staticmethod
    def _configured_project_and_user(
        db: Session, reporter: User | None = None
    ) -> tuple[CloudProject, User]:
        project_id = settings.WEWORK_FEEDBACK_PROJECT_ID.strip()
        if not project_id:
            raise FeedbackService._channel_error()
        project = (
            db.query(CloudProject)
            .filter(
                CloudProject.id == project_id,
                CloudProject.status == "active",
                loop_datetime_is_unset(CloudProject.deleted_at),
            )
            .first()
        )
        if project is None:
            raise FeedbackService._channel_error()
        if reporter is not None and project.task_provider == "local":
            return project, reporter
        if project.created_by_user_id is None:
            raise FeedbackService._channel_error()
        user = db.get(User, project.created_by_user_id)
        if user is None:
            raise FeedbackService._channel_error()
        return project, user

    @staticmethod
    def _ensure_bundle(
        db: Session,
        project: CloudProject,
        item_id: str,
        internal_item: LoopItem | None,
        user_id: int,
        report_id: str,
        bundle: UploadFile,
    ) -> None:
        filename = f"wework-feedback-{report_id}.zip"
        if internal_item is not None:
            if loop_item_service.has_attachment(db, internal_item.id, filename):
                return
            loop_item_service.add_feedback_attachment(
                db,
                internal_item,
                user_id,
                filename,
                bundle.content_type or "application/zip",
                bundle.file,
            )
        elif project.task_provider == "gitlab":
            external_loop_item_provider.attach_gitlab_upload(
                db,
                item_id,
                user_id,
                filename,
                bundle.content_type or "application/zip",
                bundle.file,
                settings.WEWORK_FEEDBACK_MAX_BUNDLE_SIZE_MB * 1024 * 1024,
            )
        # GitHub Issues have no generic file-upload API. The Issue is still
        # created, but its diagnostic bundle is intentionally not persisted.

    @staticmethod
    def _find_existing(
        db: Session, project: CloudProject, user_id: int, report_id: str
    ) -> tuple[str, LoopItem | None] | None:
        marker = FeedbackService._report_marker(report_id)
        if project.task_provider in EXTERNAL_PROVIDERS:
            items = external_loop_item_provider.list(db, project.id, user_id)
            return next(
                (
                    (str(item["id"]), None)
                    for item in items
                    if item.get("created_by_user_id") == user_id
                    and marker in str(item.get("description", ""))
                ),
                None,
            )

        item = (
            db.query(LoopItem)
            .filter(
                LoopItem.cloud_project_id == project.id,
                LoopItem.created_by_user_id == user_id,
                LoopItem.metadata_json["feedback_report_id"].as_string() == report_id,
                loop_datetime_is_unset(LoopItem.deleted_at),
            )
            .first()
        )
        return (item.id, item) if item is not None else None

    @staticmethod
    def _description(values: FeedbackCreate) -> str:
        sections = [
            values.description.strip(),
            FeedbackService._report_marker(values.report_id),
        ]
        return "\n\n".join(section for section in sections if section)

    @staticmethod
    def _report_marker(report_id: str) -> str:
        return f"Feedback report: {report_id}"

    @staticmethod
    def _channel_error() -> HTTPException:
        return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, CHANNEL_ERROR)


feedback_service = FeedbackService()
