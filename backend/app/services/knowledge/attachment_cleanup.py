# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Best-effort cleanup for attachments owned by external refresh flows."""

from __future__ import annotations

import logging
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import Integer, cast, exists, or_
from sqlalchemy.orm import Session, load_only
from sqlalchemy.orm.attributes import flag_modified

from app.models.knowledge import EXTERNAL_REFRESH_SNAPSHOT_KEY, KnowledgeDocument
from app.models.subtask_context import ContextType, SubtaskContext

logger = logging.getLogger(__name__)

EXTERNAL_WIKI_ATTACHMENT_LIFECYCLE_OWNER = "external_wiki_sync"
WEB_ATTACHMENT_LIFECYCLE_OWNER = "web_refresh"
WEB_ATTACHMENT_UNLINKED_AT_KEY = "knowledge_unlinked_at"


@dataclass(frozen=True)
class AttachmentOrphanCleanupReport:
    scanned: int = 0
    referenced: int = 0
    deleted: int = 0
    retryable_failures: int = 0

    def as_dict(self) -> dict[str, int]:
        return asdict(self)


def mark_attachments_for_orphan_cleanup(
    db: Session,
    attachment_ids: set[int],
    *,
    owner_user_id: int | None = None,
    published_attachment_id: int | None = None,
) -> None:
    """Mark attachments for deferred cleanup without changing their references."""
    ids = attachment_ids | (
        {published_attachment_id} if published_attachment_id else set()
    )
    if not ids:
        return
    query = (
        db.query(SubtaskContext)
        .options(load_only(SubtaskContext.id, SubtaskContext.type_data))
        .filter(SubtaskContext.id.in_(ids))
    )
    if owner_user_id is not None:
        query = query.filter(
            SubtaskContext.user_id == owner_user_id,
            SubtaskContext.context_type == ContextType.ATTACHMENT.value,
            SubtaskContext.subtask_id == 0,
        )
    unlinked_at = int(datetime.now(timezone.utc).timestamp())
    for context in query.all():
        data = dict(context.type_data or {})
        if context.id == published_attachment_id:
            if data.get("lifecycle_owner") != WEB_ATTACHMENT_LIFECYCLE_OWNER:
                continue
            data.pop("lifecycle_owner")
            data.pop(WEB_ATTACHMENT_UNLINKED_AT_KEY, None)
        else:
            data["lifecycle_owner"] = (
                WEB_ATTACHMENT_LIFECYCLE_OWNER
                if owner_user_id is not None
                else EXTERNAL_WIKI_ATTACHMENT_LIFECYCLE_OWNER
            )
            if owner_user_id is not None:
                data[WEB_ATTACHMENT_UNLINKED_AT_KEY] = unlinked_at
        context.type_data = data
        flag_modified(context, "type_data")


def cleanup_orphaned_knowledge_attachments(
    db: Session,
    *,
    retention_hours: int,
    batch_size: int,
    now: datetime | None = None,
) -> AttachmentOrphanCleanupReport:
    """Delete aged, explicitly refresh-owned attachments with no document link."""
    current_time = now or datetime.now(timezone.utc).replace(tzinfo=None)
    cutoff = current_time - timedelta(hours=max(1, retention_hours))
    source_config = KnowledgeDocument.source_config
    snapshot = source_config[EXTERNAL_REFRESH_SNAPSHOT_KEY]
    json_references = (
        cast(source_config["converted_attachment_id"].as_string(), Integer),
        *(
            cast(snapshot[key].as_string(), Integer)
            for key in (
                "previous_attachment_id",
                "previous_converted_attachment_id",
                "staged_attachment_id",
            )
        ),
    )
    candidates = (
        db.query(SubtaskContext.id, SubtaskContext.user_id)
        .filter(
            SubtaskContext.context_type == ContextType.ATTACHMENT.value,
            SubtaskContext.subtask_id == 0,
            SubtaskContext.created_at < cutoff,
            or_(
                SubtaskContext.type_data[WEB_ATTACHMENT_UNLINKED_AT_KEY]
                .as_integer()
                .is_(None),
                SubtaskContext.type_data[WEB_ATTACHMENT_UNLINKED_AT_KEY].as_integer()
                < int(cutoff.replace(tzinfo=timezone.utc).timestamp()),
            ),
            SubtaskContext.type_data["lifecycle_owner"]
            .as_string()
            .in_(
                (
                    EXTERNAL_WIKI_ATTACHMENT_LIFECYCLE_OWNER,
                    WEB_ATTACHMENT_LIFECYCLE_OWNER,
                )
            ),
            ~exists().where(KnowledgeDocument.attachment_id == SubtaskContext.id),
            ~exists().where(
                or_(*(ref == SubtaskContext.id for ref in json_references))
            ),
        )
        .order_by(SubtaskContext.id.asc())
        .limit(max(1, batch_size))
        .all()
    )
    candidate_owners = {context.id: context.user_id for context in candidates}
    candidate_ids = set(candidate_owners)
    if not candidate_ids:
        return AttachmentOrphanCleanupReport()

    direct_references = {
        attachment_id
        for (attachment_id,) in db.query(KnowledgeDocument.attachment_id)
        .filter(KnowledgeDocument.attachment_id.in_(candidate_ids))
        .all()
    }
    json_ids = {
        int(attachment_id)
        for row in db.query(*json_references)
        .filter(or_(*(ref.in_(candidate_ids) for ref in json_references)))
        .all()
        for attachment_id in row
        if attachment_id is not None
    }
    referenced_ids = direct_references | json_ids

    from app.services.context.context_service import context_service

    deleted = 0
    retryable_failures = 0
    for attachment_id, owner_user_id in candidate_owners.items():
        if attachment_id in referenced_ids:
            continue
        try:
            was_deleted = context_service.delete_context(
                db,
                attachment_id,
                owner_user_id,
                keep_row_on_storage_failure=True,
            )
        except Exception:  # noqa: BLE001 - one orphan must not block the batch
            db.rollback()
            logger.warning(
                "[Knowledge] Failed to clean up orphan attachment %s",
                attachment_id,
                exc_info=True,
            )
            retryable_failures += 1
            continue
        if was_deleted:
            deleted += 1
        else:
            retryable_failures += 1
    return AttachmentOrphanCleanupReport(
        scanned=len(candidate_ids),
        referenced=len(referenced_ids),
        deleted=deleted,
        retryable_failures=retryable_failures,
    )


def delete_attachment_best_effort(
    db: Session,
    owner_user_id: int,
    attachment_id: int,
    *,
    retry_orphan_cleanup: bool = False,
) -> None:
    """Delete one attachment owned by a knowledge document flow.

    Never raises: an attachment that cannot be deleted is logged and left
    for scoped retry when requested, because the caller's business outcome
    (index swap, failure marking, document deletion) must not be blocked by
    storage cleanup.
    """
    from app.services.context.context_service import context_service

    try:
        if retry_orphan_cleanup:
            mark_attachments_for_orphan_cleanup(db, {attachment_id})
            db.commit()
            deleted = context_service.delete_context(
                db=db,
                context_id=attachment_id,
                user_id=owner_user_id,
                keep_row_on_storage_failure=True,
            )
        else:
            deleted = context_service.delete_context(
                db=db,
                context_id=attachment_id,
                user_id=owner_user_id,
            )
        if deleted:
            logger.info("[Knowledge] Deleted attachment %s", attachment_id)
        else:
            logger.warning(
                "[Knowledge] Attachment %s could not be deleted; left for "
                "orphan cleanup",
                attachment_id,
            )
    except Exception as exc:  # noqa: BLE001 - cleanup must remain best-effort
        logger.warning(
            "[Knowledge] Failed to delete attachment %s: %s; left for orphan "
            "cleanup",
            attachment_id,
            exc,
        )
