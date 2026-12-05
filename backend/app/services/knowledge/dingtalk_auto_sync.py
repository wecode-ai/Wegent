# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Daily refresh of explicitly enabled knowledge-base copies."""

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.models.user import User
from app.services.knowledge.external_document_import import (
    ExternalDocumentRefreshResult,
    external_document_import_service,
)
from app.services.knowledge.external_document_providers import (
    ExternalDocumentFetchError,
    ExternalSourceUnavailableError,
    get_external_document_provider,
)
from app.services.knowledge.index_state_machine import ACTIVE_INDEX_STATUSES
from app.services.knowledge.knowledge_service import KnowledgeService
from shared.event_reporting.catalogs.knowledge import emit_external_event
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)

SCAN_EXPIRES_SECONDS = 24 * 60 * 60
SYNC_CHECK_FAILED_CODE = "external_sync_check_failed"


def _emit_copy_check(
    *,
    kb_id: int | None,
    document_id: int,
    generation: int,
    decision: str,
    status: str,
    error_code: str | None = None,
) -> None:
    emit_external_event(
        "knowledge.external.document.checked",
        kb_id=kb_id,
        document_id=document_id,
        status=status,
        operation_id=generation,
        data={
            "provider": "dingtalk",
            "trigger": "dingtalk_auto_sync",
            "generation": generation,
            "decision": decision,
        },
        error_code=error_code,
    )


def is_copy_sync_enabled(knowledge_base: Kind) -> bool:
    """Whether a knowledge base has opted into daily copy refreshes."""
    spec = knowledge_base.json.get("spec", {})
    return bool(spec.get("dingtalkAutoSyncEnabled", False))


def queue_dingtalk_scan(knowledge_base_id: int | None = None) -> str:
    """Queue the daily scan for one knowledge base, or for every enabled one."""
    from app.tasks.dingtalk_auto_sync_tasks import scan_dingtalk_copies

    task = scan_dingtalk_copies.apply_async(
        args=[knowledge_base_id], expires=SCAN_EXPIRES_SECONDS
    )
    return task.id


@dataclass(frozen=True)
class _CopyContext:
    """Resolved inputs of one copy attempt, or why the attempt cannot run."""

    document: KnowledgeDocument | None = None
    user: User | None = None
    reason: str = ""

    @property
    def eligible(self) -> bool:
        return self.document is not None and self.user is not None


def _resolve_copy_context(
    db: Session,
    document_id: int,
    expected_generation: int,
    *,
    for_update: bool = False,
) -> _CopyContext:
    """Resolve current settings and the original importer permission.

    Rejections carry a reason instead of returning ``None`` so a scheduled
    copy that is skipped can be explained in one log line.
    """
    if for_update:
        document = (
            db.query(KnowledgeDocument)
            .filter(KnowledgeDocument.id == document_id)
            .with_for_update()
            .populate_existing()
            .first()
        )
    else:
        document = db.get(KnowledgeDocument, document_id, populate_existing=True)
    if document is None:
        return _CopyContext(reason="document_not_found")
    if document.external_provider != "dingtalk":
        return _CopyContext(document=document, reason="not_a_dingtalk_copy")
    if document.index_generation != expected_generation:
        return _CopyContext(document=document, reason="stale_generation")
    if document.index_status in ACTIVE_INDEX_STATUSES:
        return _CopyContext(document=document, reason="index_in_progress")
    user = db.get(User, document.user_id)
    if user is None:
        return _CopyContext(document=document, reason="importer_missing")
    if not user.is_active:
        return _CopyContext(document=document, reason="importer_inactive")
    kb, has_access = KnowledgeService.get_knowledge_base(db, document.kind_id, user.id)
    if not kb or not has_access:
        return _CopyContext(document=document, reason="knowledge_base_access_lost")
    if not is_copy_sync_enabled(kb):
        return _CopyContext(document=document, reason="auto_sync_disabled")
    if not KnowledgeService.can_manage_knowledge_base_documents(
        db, document.kind_id, user.id
    ):
        return _CopyContext(document=document, reason="manage_permission_required")

    return _CopyContext(document=document, user=user)


def _log_skipped_copy(
    context: _CopyContext, document_id: int, expected_generation: int, stage: str
) -> None:
    """Explain a copy that was filtered out before any provider call."""
    logger.info(
        "[DingTalk Sync] skip stage=%s document_id=%s generation=%s reason=%s",
        stage,
        document_id,
        expected_generation,
        context.reason,
    )


def _index_timed_out(document: KnowledgeDocument) -> bool:
    return (
        document.index_status == DocumentIndexStatus.FAILED
        and (document.processing_error_payload or {}).get("code") == "indexing_timeout"
    )


def _is_unchanged(
    document: KnowledgeDocument, baseline: int | None, update_time: int | None
) -> bool:
    """Whether the probe gives no reason to queue an automatic refresh.

    An available copy with a baseline stays unchanged if the source timestamp
    is missing or matches. An available copy without a baseline can refresh
    to establish one.

    After an indexing timeout, automatic refresh requires a confirmed source
    change. Without an indexed baseline, the first usable timestamp is saved
    as an observation for that generation. Only a later, different timestamp
    triggers automatic refresh.
    """
    no_evidence_of_change = (
        baseline is not None if update_time is None else baseline == update_time
    )
    if _index_timed_out(document):
        # Only a confirmed source change can start an automatic refresh after timeout.
        return baseline is None or no_evidence_of_change
    return bool(
        no_evidence_of_change
        and document.index_status == DocumentIndexStatus.SUCCESS
        and document.is_active
        and document.attachment_id
    )


def _queue_refresh(
    db: Session, document: KnowledgeDocument, expected_generation: int
) -> ExternalDocumentRefreshResult:
    """Queue the refresh a manual reimport performs and report the outcome."""
    result = external_document_import_service.refresh_existing_document(
        db, document, expected_generation=expected_generation
    )
    logger.info(
        "[DingTalk Sync] refresh document_id=%s generation=%s started=%s outcome=%s",
        document.id,
        expected_generation,
        result.started,
        result.reason or "queued",
    )
    return result


def _document_sync_config(document: KnowledgeDocument) -> dict:
    """Read the copy's recorded sync metadata, tolerating its absence."""
    external = document.external_source_config
    sync = external.get("sync")
    return dict(sync) if isinstance(sync, dict) else {}


def _sync_check_metadata(document: KnowledgeDocument) -> dict:
    """Start from the copy's sync metadata and stamp this check's time."""
    sync = _document_sync_config(document)
    sync["last_checked_at"] = datetime.now(timezone.utc).isoformat()
    return sync


def _mark_source_accessible(
    db: Session, document: KnowledgeDocument, sync: dict
) -> None:
    """Record a probe that reached the source, clearing a recorded warning."""
    sync.pop("last_error_code", None)
    document.update_external_source_config(
        status="accessible", last_error=None, sync=sync
    )
    db.commit()


def _mark_source_inaccessible(
    db: Session, document: KnowledgeDocument, exc: ExternalSourceUnavailableError
) -> None:
    """Record a source the provider reported gone, keeping the copy usable."""
    sync = _sync_check_metadata(document)
    sync["last_error_code"] = exc.error_code
    document.update_external_source_config(
        status="inaccessible", last_error=str(exc), sync=sync
    )
    db.commit()


def _mark_sync_check_failed(
    db: Session, document: KnowledgeDocument, message: str | None = None
) -> None:
    """Record a check that proved nothing about the source.

    The check time always moves; an inconclusive check never replaces the
    specific reason already recorded for a source that was found gone.
    """
    sync = _sync_check_metadata(document)
    if document.external_source_config.get("status") == "inaccessible":
        document.update_external_source_config(sync=sync)
    else:
        sync["last_error_code"] = SYNC_CHECK_FAILED_CODE
        updates: dict[str, object] = {"status": "sync_error", "sync": sync}
        # The provider's failure text is user-facing; keep the previous one
        # when this attempt carries none.
        if message and message.strip():
            updates["last_error"] = message.strip()
        document.update_external_source_config(**updates)
    db.commit()


@trace_sync(tracer_name="knowledge.auto_sync")
def refresh_dingtalk_copy(
    db: Session, document_id: int, expected_generation: int
) -> bool:
    """Probe before invalidating a copy, then queue the regular refresh.

    The probe outcome is recorded on the copy: a source the provider reported
    gone is marked inaccessible while the copy keeps serving its last
    successful body, and an inconclusive check is recorded separately so a
    timeout is never mistaken for a deletion.
    The queued refresh is the same path a manual reimport takes, so the body
    fetch stays the single owner of the imported content and its baseline.
    """
    context = _resolve_copy_context(db, document_id, expected_generation)
    kb_id = context.document.kind_id if context.document is not None else None
    if not context.eligible:
        _log_skipped_copy(context, document_id, expected_generation, "precheck")
        _emit_copy_check(
            kb_id=kb_id,
            document_id=document_id,
            generation=expected_generation,
            decision=context.reason,
            status="skipped",
        )
        return False
    document, user = context.document, context.user
    provider = get_external_document_provider("dingtalk")
    probe_error: ExternalDocumentFetchError | None = None
    update_time: int | None = None
    try:
        update_time = asyncio.run(
            provider.get_update_time(db, user, document.external_resource_id)
        )
    except ExternalDocumentFetchError as exc:
        probe_error = exc

    # The provider call may outlive a manual refresh. Discard its old ORM state
    # and lock the current row before writing the probe result's JSON metadata.
    db.rollback()
    context = _resolve_copy_context(
        db, document_id, expected_generation, for_update=True
    )
    kb_id = context.document.kind_id if context.document is not None else None
    if not context.eligible:
        db.rollback()
        _log_skipped_copy(context, document_id, expected_generation, "recheck")
        _emit_copy_check(
            kb_id=kb_id,
            document_id=document_id,
            generation=expected_generation,
            decision=context.reason,
            status="skipped",
        )
        return False
    document = context.document

    if isinstance(probe_error, ExternalSourceUnavailableError):
        _mark_source_inaccessible(db, document, probe_error)
        logger.warning(
            "[DingTalk Sync] source unavailable document_id=%s generation=%s "
            "code=%s error=%s",
            document_id,
            expected_generation,
            probe_error.error_code,
            probe_error,
        )
        _emit_copy_check(
            kb_id=kb_id,
            document_id=document_id,
            generation=expected_generation,
            decision="source_unavailable",
            status="failure",
            error_code=probe_error.error_code,
        )
        return False
    if probe_error is not None:
        _mark_sync_check_failed(db, document, str(probe_error))
        logger.warning(
            "[DingTalk Sync] probe failed document_id=%s generation=%s error=%s",
            document_id,
            expected_generation,
            probe_error,
        )
        _emit_copy_check(
            kb_id=kb_id,
            document_id=document_id,
            generation=expected_generation,
            decision="check_failed",
            status="failure",
            error_code=SYNC_CHECK_FAILED_CODE,
        )
        return False
    baseline = document.external_source_config.get("source_update_time")
    sync = _sync_check_metadata(document)
    observation = sync.get("index_timeout_probe")
    if baseline is None and _index_timed_out(document):
        if (
            isinstance(observation, dict)
            and observation.get("generation") == expected_generation
            and isinstance(observation.get("update_time"), int)
        ):
            baseline = observation["update_time"]
        elif update_time is not None:
            # Capture a source observation without treating this version as indexed.
            sync["index_timeout_probe"] = {
                "generation": expected_generation,
                "update_time": update_time,
            }
    else:
        sync.pop("index_timeout_probe", None)
    unchanged = _is_unchanged(document, baseline, update_time)
    _mark_source_accessible(db, document, sync)
    if unchanged:
        logger.info(
            "[DingTalk Sync] unchanged document_id=%s generation=%s "
            "baseline_update_time=%s live_update_time=%s",
            document.id,
            expected_generation,
            baseline,
            update_time,
        )
        _emit_copy_check(
            kb_id=kb_id,
            document_id=document_id,
            generation=expected_generation,
            decision="unchanged",
            status="success",
        )
        return False
    refresh = _queue_refresh(db, document, expected_generation)
    queued = refresh.started and refresh.reason != "dispatch_failed"
    failed = refresh.reason == "dispatch_failed"
    _emit_copy_check(
        kb_id=kb_id,
        document_id=document_id,
        generation=expected_generation,
        decision="refresh_queued" if queued else refresh.reason,
        status="success" if queued else "failure" if failed else "skipped",
        error_code="external_import_dispatch_failed" if failed else None,
    )
    return queued
