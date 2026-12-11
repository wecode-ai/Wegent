# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Background maintenance for dynamic connector OAuth registrations."""

import logging

from app.core.celery_app import celery_app
from app.core.distributed_lock import distributed_lock
from app.db.session import SessionLocal
from app.services.connector_oauth_cleanup import cleanup_oauth_registrations
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)


@celery_app.task(name="app.tasks.connector_oauth_tasks.cleanup_registrations")
@trace_sync(span_name="connector_oauth.cleanup_registrations", tracer_name=__name__)
def cleanup_registrations() -> dict:
    with distributed_lock.acquire_watchdog_context(
        "connector-oauth-registration-cleanup", expire_seconds=120
    ) as acquired:
        if not acquired:
            return {"status": "locked"}
        with SessionLocal() as db:
            report = cleanup_oauth_registrations(db)
    logger.info("Connector OAuth registration cleanup: %s", report)
    return {"status": "completed", **report}
