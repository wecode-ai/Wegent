# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Scheduling metadata stored with a webpage document."""

from datetime import datetime, timedelta, timezone

from app.models.knowledge import WEB_CHECK_KEY, WEB_HTTP_KEY, KnowledgeDocument
from shared.event_reporting.catalogs.knowledge import observe


def web_check_due(state: dict | None, now: datetime) -> bool:
    return ((state or {}).get("next_check_at") or "") <= now.isoformat()


def record_web_check(
    document: KnowledgeDocument,
    now: datetime,
    *,
    error: str | None = None,
    missing: bool = False,
) -> None:
    config = dict(document.source_config or {})
    attempts = int((config.get(WEB_CHECK_KEY) or {}).get("consecutive_failures", 0))
    failures = min(attempts + 1, 32) if error else 0
    days = min(2 ** max(0, min(failures - 2, 5)), 28)
    if missing:
        days = max(days, 7)
    config[WEB_CHECK_KEY] = {
        "last_checked_at": now.isoformat(),
        "last_error": error,
        "consecutive_failures": failures,
        "next_check_at": (now + timedelta(days=days) if error else now).isoformat(),
    }
    if error:
        config.pop(WEB_HTTP_KEY, None)
    document.source_config = config


def apply_web_refresh(
    document: KnowledgeDocument,
    metadata: dict,
    *,
    attachment_id: int | None = None,
    file_size: int | None = None,
) -> None:
    """Land metadata only when the matching body is known to be current."""
    document.source_config = {**(document.source_config or {}), **metadata}
    if attachment_id is not None:
        document.attachment_id = attachment_id
        document.file_size = file_size
        document.file_extension = "md"
        document.converted_attachment_id = None
    record_web_check(document, datetime.now(timezone.utc))


def emit_manual_web_refresh(
    kb_id: int | None, document_id: int, file_size: int, *, reindexed: bool
) -> None:
    observe(
        "knowledge.document.content.updated",
        lambda: {
            "kb_id": kb_id,
            "document_id": document_id,
            "data": {
                "trigger": "web_refresh",
                "content_bytes": file_size,
                "reindex_requested": reindexed,
            },
        },
    )
