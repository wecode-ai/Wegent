# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Create idempotent Wework feedback items in the configured project."""

from __future__ import annotations

import logging
import time
from hashlib import sha256

from fastapi import HTTPException, UploadFile, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.delivery import (
    CloudProject,
    FeedbackReceiptIndex,
    LoopItem,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
)
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.delivery import LoopItemCreate
from app.schemas.feedback import FeedbackCreate, FeedbackResponse
from app.services.cloud_projects.access import require_cloud_project_role
from app.services.feedback_reporters import require_feedback_reporter
from app.services.loop_items.external_provider import external_loop_item_provider
from app.services.loop_items.provider_router import loop_item_provider_router
from app.services.loop_items.service import loop_item_service

logger = logging.getLogger(__name__)

CHANNEL_ERROR = "反馈通道异常，请联系开发者"
EXTERNAL_PROVIDERS = {"github", "gitlab"}
# Allow recovery after a worker dies, without holding a lock during network I/O.
UPLOAD_LEASE_SECONDS = 300


class FeedbackService:
    def submit(
        self,
        db: Session,
        values: FeedbackCreate,
        bundle: UploadFile | None,
        expected_project_id: str | None = None,
        *,
        reporter: User | None = None,
        receipt_token: str | None = None,
    ) -> FeedbackResponse:
        project, user = self._configured_project_and_user(db, reporter)
        self._check_target(project, expected_project_id)
        provider = project.task_provider
        user_id = user.id
        receipt, index, internal_item = self._issue_receipt(
            db,
            project,
            user,
            values,
            bundle is not None,
            reporter is not None,
            receipt_token,
        )
        if bundle is None:
            return receipt
        if provider == "github":
            receipt.attachment_error = "unsupported"
            return receipt
        claim = self._claim_upload(db, index)
        if claim is None:
            return receipt
        try:
            self._ensure_bundle(
                db,
                project,
                receipt.item_id,
                internal_item,
                user_id,
                receipt.report_id,
                bundle,
                claim,
            )
        except Exception as error:
            db.rollback()
            reason = (
                "too_large"
                if isinstance(error, HTTPException) and error.status_code == 413
                else "failed"
            )
            self._finish_upload(db, claim, reason)
            if receipt_token is None:
                # Older clients do not understand a partial receipt.
                raise
            logger.warning(
                "Feedback attachment failed report_id=%s type=%s",
                values.report_id,
                type(error).__name__,
            )
            receipt.attachment_error = reason
        return receipt

    @staticmethod
    def _upload_active(index: FeedbackReceiptIndex) -> bool:
        return (
            index.status == "uploading"
            and index.metadata_json["upload_until"] > time.time()
        )

    def _claim_upload(
        self, db: Session, index: FeedbackReceiptIndex
    ) -> tuple[str, int] | None:
        db.refresh(index, with_for_update=True)
        if index.status == "attached":
            db.commit()
            return None
        if self._upload_active(index):
            db.rollback()
            # The client will check the existing receipt instead of resubmitting.
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "Attachment upload in progress"
            )
        index.version += 1
        index.status = "uploading"
        index.metadata_json = {
            **index.metadata_json,
            "upload_until": time.time() + UPLOAD_LEASE_SECONDS,
        }
        claim = (index.id, index.version)
        db.commit()
        return claim

    @staticmethod
    def _renew_upload(db: Session, claim: tuple[str, int]) -> None:
        # Revalidate ownership before publishing an external link. A worker
        # that lost its lease must not edit the issue after another retry.
        key, version = claim
        index = db.get(
            FeedbackReceiptIndex, key, populate_existing=True, with_for_update=True
        )
        if index is None or index.version != version or index.status != "uploading":
            db.rollback()
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "Upload claim expired"
            )
        index.metadata_json = {
            **index.metadata_json,
            "upload_until": time.time() + UPLOAD_LEASE_SECONDS,
        }
        db.commit()

    @staticmethod
    def _finish_upload(
        db: Session, claim: tuple[str, int], outcome: str, *, commit: bool = True
    ) -> None:
        # Only the worker that owns this attempt may publish its result.
        key, version = claim
        updated = (
            db.query(FeedbackReceiptIndex)
            .filter_by(id=key, version=version, status="uploading")
            .update({"status": outcome}, synchronize_session="evaluate")
        )
        if not updated:
            db.rollback()
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "Upload claim expired"
            )
        if commit:
            db.commit()

    def _issue_receipt(
        self,
        db: Session,
        project: CloudProject,
        user: User,
        values: FeedbackCreate,
        with_bundle: bool,
        authenticated: bool,
        receipt_token: str | None,
    ) -> tuple[FeedbackResponse, FeedbackReceiptIndex, LoopItem | None]:
        user_id = user.id
        project_id = str(project.id)
        provider = project.task_provider
        can_edit = (
            require_feedback_reporter(db, project, user_id)
            if authenticated and provider == "local"
            else False
        )
        proof = self._proof(receipt_token)
        key = self._receipt_key(project, user_id, values.report_id)
        index = db.get(FeedbackReceiptIndex, key)
        if index is not None:
            if index.metadata_json.get("proof") != proof or not index.name:
                raise HTTPException(
                    status.HTTP_409_CONFLICT, "Feedback receipt unavailable"
                )
            item_id = index.name
            internal_item = db.get(LoopItem, item_id) if provider == "local" else None
            if provider == "local" and (
                internal_item is None
                or not loop_datetime_value_is_unset(internal_item.deleted_at)
                or str(internal_item.cloud_project_id) != str(project.id)
                or internal_item.created_by_user_id != user_id
            ):
                raise HTTPException(
                    status.HTTP_409_CONFLICT, "Feedback Issue unavailable"
                )
            duplicate = True
        else:
            # Only clients predating receipts can have a report without an index.
            existing = (
                self._find_existing(db, project, user_id, values.report_id)
                if receipt_token is None
                else None
            )
            duplicate = existing is not None
            if not authenticated and provider == "local" and not duplicate:
                require_cloud_project_role(db, project.id, user_id, BaseRole.Developer)
                can_edit = True
            index = FeedbackReceiptIndex(
                id=key,
                cloud_project_id=project.id,
                user_id=user_id,
                metadata_json={"proof": proof} if proof else {},
                status=(
                    ("unsupported" if provider == "github" else "pending")
                    if with_bundle
                    else "submitted"
                ),
            )
            item_id, internal_item = self._commit_issue(
                db, index, project, user, values, can_edit, existing
            )

        receipt = FeedbackResponse(
            report_id=values.report_id,
            project_id=project_id,
            item_id=item_id,
            duplicate=duplicate,
        )
        return receipt, index, internal_item

    def _commit_issue(
        self,
        db: Session,
        index: FeedbackReceiptIndex,
        project: CloudProject,
        user: User,
        values: FeedbackCreate,
        can_edit: bool,
        existing: tuple[str, LoopItem | None] | None,
    ) -> tuple[str, LoopItem | None]:
        db.add(index)
        # Reserve the unique receipt before creating a potentially external Issue.
        try:
            db.flush()
        except IntegrityError as error:
            db.rollback()
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Feedback already in progress"
            ) from error
        try:
            item_id, internal_item = existing or self._create_item(
                db, project, user, values, can_edit
            )
            index.name = item_id
            index.parent_id = item_id if internal_item is not None else None
            db.commit()
        except Exception:
            db.rollback()
            raise
        return item_id, internal_item

    @staticmethod
    def _check_target(project: CloudProject, expected_project_id: str | None) -> None:
        if expected_project_id is not None and str(project.id) != expected_project_id:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "The feedback destination changed"
            )

    @staticmethod
    def _proof(token: str | None) -> str | None:
        return sha256(token.encode()).hexdigest() if token else None

    def destination(
        self,
        db: Session,
        reporter: User | None,
        expected_project_id: str | None,
        report_id: str,
        receipt_token: str | None,
    ) -> dict[str, object]:
        if not settings.WEWORK_FEEDBACK_PROJECT_ID.strip():
            return {"state": "unconfigured"}
        project, user = self._configured_project_and_user(db, reporter)
        self._check_target(project, expected_project_id)
        if project.task_provider == "local" and reporter is not None:
            require_feedback_reporter(db, project, user.id)
        else:
            require_cloud_project_role(db, project.id, user.id, BaseRole.Developer)
        result: dict[str, object] = {
            "state": "configured",
            "project_id": str(project.id),
        }
        if project.task_provider == "github":
            result["accepts_bundle"] = False
        if report_id and expected_project_id and receipt_token:
            key = self._receipt_key(project, user.id, report_id)
            index = db.get(FeedbackReceiptIndex, key)
            if (
                index
                and index.name
                and not self._upload_active(index)
                and index.metadata_json.get("proof") == self._proof(receipt_token)
            ):
                result["item_id"] = index.name
                result["attached"] = index.status in {"attached", "submitted"} or (
                    project.task_provider == "local"
                    and loop_item_service.has_attachment(
                        db, index.name, f"wework-feedback-{report_id}.zip"
                    )
                )
                if not result["attached"]:
                    result["attachment_error"] = (
                        index.status
                        if index.status in {"too_large", "unsupported"}
                        else "failed"
                    )
        return result

    @staticmethod
    def _receipt_key(project: CloudProject, user_id: int, report_id: str) -> str:
        scope = f"feedback:{project.id}:{project.task_provider}:{user_id}:{report_id}"
        return sha256(scope.encode()).hexdigest()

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
            commit=False,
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
        claim: tuple[str, int],
    ) -> None:
        filename = f"wework-feedback-{report_id}.zip"
        if internal_item is not None:
            if loop_item_service.has_attachment(db, internal_item.id, filename):
                FeedbackService._finish_upload(db, claim, "attached")
                return
            loop_item_service.add_feedback_attachment(
                db,
                internal_item,
                user_id,
                filename,
                bundle.content_type or "application/zip",
                bundle.file,
                before_commit=lambda: FeedbackService._finish_upload(
                    db, claim, "attached", commit=False
                ),
            )
        elif project.task_provider == "gitlab":
            attachment = external_loop_item_provider.attach_gitlab_upload(
                db,
                item_id,
                user_id,
                filename,
                bundle.content_type or "application/zip",
                bundle.file,
                settings.WEWORK_FEEDBACK_MAX_BUNDLE_SIZE_MB * 1024 * 1024,
                before_publish=lambda: FeedbackService._renew_upload(db, claim),
            )
            if not attachment or not attachment.get("id"):
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY, "Missing GitLab attachment"
                )
            FeedbackService._finish_upload(db, claim, "attached")
        else:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Unsupported feedback provider"
            )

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
