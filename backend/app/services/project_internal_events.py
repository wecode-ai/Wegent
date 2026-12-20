# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Transactional Issue events using the project event queue."""

import hashlib
import json
from typing import Any

from sqlalchemy.orm import Session, aliased

from app.models.delivery import (
    CloudProject,
    LoopItem,
    ProjectAutomationRule,
    ProjectAutomationRun,
    ProjectIncomingEvent,
    ProjectIncomingHook,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
)
from app.services.project_automation_domain import ProjectAutomationEvent
from app.services.project_event_sources import normalize_observed_resource
from app.services.project_event_wakeup import NATIVE_QUEUED, READY_RECEIPT_PREFIX
from shared.telemetry.decorators import trace_async


def rule_subscription_id(rule: ProjectAutomationRule) -> str | None:
    config = (rule.metadata_json or {}).get("event_config") or {}
    return str(config.get("subscription_id") or "") or None


def creation_subscriptions(
    db: Session, project_id: str, rules: list[ProjectAutomationRule]
) -> set[str | None]:
    """Check all scoped candidates in one read. None denotes unscoped rules."""
    if not rules:
        return set()
    wanted = {rule_subscription_id(rule) for rule in rules}
    include_default = None in wanted
    wanted.discard(None)
    hook = ProjectIncomingHook
    active = (hook.status == "active") & loop_datetime_is_unset(hook.deleted_at)
    candidates = db.query(hook.id, active.label("active")).filter(
        hook.cloud_project_id == project_id, hook.source == "wework"
    )
    # Bound the default lookup to one live subscription or a single tombstone.
    # Fetch the explicitly named IDs in the same statement as that lookup.
    scoped = candidates.filter(hook.id.in_(wanted))
    if include_default:
        default = candidates.order_by(active.desc(), hook.id).limit(1).subquery()
        candidates = db.query(default)
        if wanted:
            candidates = candidates.union_all(scoped)
    else:
        candidates = scoped
    rows = candidates.all()
    valid: set[str | None] = {str(row.id) for row in rows if row.active}
    if include_default and (not rows or valid):
        valid.add(None)
    return valid


def internal_subscription(
    db: Session,
    project_id: str,
    *,
    subscription_id: str | None = None,
    lock: bool = False,
) -> ProjectIncomingHook | None:
    """Prefer a live subscription, retaining a tombstone to honor opt-outs."""
    active = (ProjectIncomingHook.status == "active") & loop_datetime_is_unset(
        ProjectIncomingHook.deleted_at
    )
    query = (
        db.query(ProjectIncomingHook)
        .filter(
            ProjectIncomingHook.cloud_project_id == project_id,
            ProjectIncomingHook.source == "wework",
        )
        .order_by(active.desc(), ProjectIncomingHook.id)
        .populate_existing()
    )
    if subscription_id:
        query = query.filter(ProjectIncomingHook.id == subscription_id)
    if lock:
        query = query.with_for_update(read=True)
    return query.first()


def active_internal_subscription(hook: ProjectIncomingHook, project_id: str) -> bool:
    return (
        str(hook.cloud_project_id) == str(project_id)
        and hook.source == "wework"
        and hook.status == "active"
        and loop_datetime_value_is_unset(hook.deleted_at)
    )


def issue_creation_public_id(hook_id: str, issue_id: str) -> str:
    """Shared with issue_creation::automation::public_id in the native scheduler."""
    key = json.dumps(
        ["task.created", hook_id, issue_id], ensure_ascii=False, separators=(",", ":")
    )
    return hashlib.sha256(key.encode()).hexdigest()[:36]


def ensure_internal_subscription(
    db: Session,
    project_id: str,
) -> ProjectIncomingHook:
    hook = internal_subscription(db, project_id)
    if hook is not None:
        return hook
    project = (
        db.query(CloudProject)
        .filter(CloudProject.id == project_id)
        .with_for_update()
        .one_or_none()
    )
    if project is None:
        raise RuntimeError("Cloud project is unavailable")
    hook = internal_subscription(db, project_id, lock=True)
    if hook is not None:
        return hook
    hook = ProjectIncomingHook(
        public_id=hashlib.sha256(f"wework-project:{project_id}".encode()).hexdigest()[
            :36
        ],
        cloud_project_id=project_id,
        name="Wework",
        status="active",
        source="wework",
        created_by_user_id=project.created_by_user_id,
        updated_by_user_id=project.created_by_user_id,
        metadata_json={
            "schema_version": 1,
            "source_type": "wework",
            "collection_mode": "internal",
            "resource": normalize_observed_resource(
                "wework",
                {
                    "resource_type": "project_space",
                    "external_id": project_id,
                    "display_name": project.name,
                },
            ),
            "health": {"status": "healthy"},
        },
    )
    db.add(hook)
    db.flush()
    return hook


def internal_event_public_id(
    hook: ProjectIncomingHook,
    event: ProjectAutomationEvent,
) -> str:
    if event.event_type == "task.created" and event.source == "local":
        return issue_creation_public_id(str(hook.id), event.subject_id)
    identity = event.event_id or json.dumps(
        {
            "type": event.event_type,
            "subject": event.subject_id,
            "payload": event.payload,
        },
        ensure_ascii=False,
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(f"{hook.id}:{identity}".encode()).hexdigest()[:36]


def feedback_revision(rule: ProjectAutomationRule) -> str | None:
    """Read a server grant only on its own source rule and destination."""
    metadata = rule.metadata_json or {}
    grant = metadata.get("feedback_handoff_grant")
    config = metadata.get("event_config")
    if not isinstance(grant, dict) or not isinstance(config, dict):
        return None
    revision = grant.get("revision")
    actor = grant.get("user_id")
    destination = config.get("feedback_handoff")
    if (
        metadata.get("trigger_type") != "event"
        or metadata.get("event_type") != "task.created"
        or not isinstance(revision, str)
        or not revision
        or type(actor) is not int
        or actor <= 0
        or grant.get("source_project_id") != str(rule.cloud_project_id)
        or grant.get("source_rule_id") != rule.id
        or not isinstance(destination, dict)
        or grant.get("destination") != destination
    ):
        return None
    return revision


def _feedback_receipt(
    db: Session, run: ProjectAutomationRun, event: dict
) -> tuple[ProjectIncomingEvent, ProjectIncomingHook]:
    hook_id = event.get("subscription_id")
    if (
        not isinstance(hook_id, str)
        or not hook_id
        or not run.task_id
        or event.get("event_id") != issue_creation_public_id(hook_id, run.task_id)
    ):
        raise ValueError("The original feedback event is unavailable")
    hook = aliased(ProjectIncomingHook)
    pair = (
        db.query(ProjectIncomingEvent, hook)
        .join(hook, hook.id == ProjectIncomingEvent.parent_id)
        .filter(
            ProjectIncomingEvent.public_id == event["event_id"],
            ProjectIncomingEvent.cloud_project_id == run.cloud_project_id,
            ProjectIncomingEvent.parent_id == hook_id,
            ProjectIncomingEvent.source == "wework",
            ProjectIncomingEvent.title == "task.created",
            ProjectIncomingEvent.status == "processed",
            loop_datetime_is_unset(ProjectIncomingEvent.deleted_at),
            hook.cloud_project_id == run.cloud_project_id,
            hook.source == "wework",
            hook.status == "active",
            loop_datetime_is_unset(hook.deleted_at),
        )
        .populate_existing()
        .with_for_update()
        .one_or_none()
    )
    if pair is None:
        raise ValueError("The original feedback event is unavailable or already queued")
    return pair[0], pair[1]


def _verify_feedback_event(
    row: ProjectIncomingEvent,
    hook: ProjectIncomingHook,
    run: ProjectAutomationRun,
    rule: ProjectAutomationRule,
    event: dict,
    revision: str,
) -> None:
    from app.services.project_automations import project_automation_processor

    stored = row.metadata_json or {}
    normalized = stored.get("normalized_events")
    if (
        stored.get("collection_mode") != "internal"
        or stored.get("automation_id") != rule.id
        or stored.get("feedback_handoff_revision") != revision
        or stored.get("matched_runs") != [run.id]
        or not isinstance(normalized, list)
        or len(normalized) != 1
        or stored.get("actor_user_id") != event.get("actor_user_id")
        or not isinstance(stored.get("payload"), dict)
        or stored["payload"].get("id") != run.task_id
        or stored["payload"].get("cloud_project_id") != str(run.cloud_project_id)
        or stored["payload"] != event.get("payload")
        or event.get("subject_id") != run.task_id
        or event.get("source") != "wework"
        or event.get("type") != "task.created"
        or event.get("subject_type") != "task"
    ):
        raise ValueError("The original feedback event or authorization has changed")
    try:
        restored = _restore_event(row, hook)
    except (KeyError, TypeError) as exc:
        raise ValueError("The original feedback event is malformed") from exc
    if (
        restored.subject_id != run.task_id
        or restored.subject_type != "task"
        or restored.event_type != "task.created"
        or run.public_id
        != project_automation_processor._event_run_public_id(restored, rule)
    ):
        raise ValueError("The original feedback event does not match this run")


def requeue_feedback_retry(
    db: Session, rule: ProjectAutomationRule, run: ProjectAutomationRun
) -> str | None:
    """Retry the same run through Rust without minting a new grant or event."""
    metadata = run.metadata_json or {}
    if "feedback_handoff_status" not in metadata:
        return None
    event = metadata.get("event")
    revision = feedback_revision(rule)
    if (
        not revision
        or rule.status != "enabled"
        or not loop_datetime_value_is_unset(rule.deleted_at)
        or not isinstance(event, dict)
        or metadata.get("trigger") != "event"
        or metadata.get("task_origin") != "existing_issue"
        or metadata.get("execution_target")
        != {"kind": "existing_issue", "task_id": run.task_id}
    ):
        raise ValueError("The original feedback rule or run is unavailable")
    row, hook = _feedback_receipt(db, run, event)
    _verify_feedback_event(row, hook, run, rule, event, revision)
    row.metadata_json = {
        **row.metadata_json,
        "attempt_count": 0,
        "feedback_retry": {
            "rule_id": rule.id,
            "run_id": run.id,
            "version": run.version + 1,
        },
    }
    row.status = NATIVE_QUEUED
    row.storage_prefix = READY_RECEIPT_PREFIX + str(row.id)
    row.version += 1
    return str(row.id)


def queue_issue_status_changed(
    db: Session,
    *,
    item: LoopItem,
    previous_status: str,
    actor_user_id: int | None = None,
    automation_run_id: str | None = None,
    automation_id: str | None = None,
    payload: dict[str, Any] | None = None,
) -> ProjectIncomingEvent | None:
    """Queue an actual transition atomically with the Issue's state update."""
    if item.status == previous_status:
        return
    from app.services.project_incoming_hooks import project_incoming_hook_service

    event_payload: dict[str, Any] = {
        **(payload or {}),
        "id": str(item.id),
        "title": item.title,
        "version": item.version,
        "status": item.status,
        "previous_status": previous_status,
        "priority": item.priority,
        "tags": item.tags,
        "status_history_length": len(
            (item.metadata_json or {}).get("status_history", [])
        ),
    }
    event_payload.pop("caused_by_automation_rule_id", None)
    run = db.get(ProjectAutomationRun, automation_run_id) if automation_run_id else None
    if run is not None:
        event_payload["caused_by_automation_rule_id"] = str(run.parent_id)
    return project_incoming_hook_service.queue_internal(
        db,
        ProjectAutomationEvent(
            event_type="task.status_changed",
            project_id=str(item.cloud_project_id),
            subject_id=str(item.id),
            source="wework",
            actor_user_id=actor_user_id,
            payload=event_payload,
            event_id=(
                f"issue-status:{item.id}:{item.version}:"
                f"{previous_status}:{item.status}"
            ),
        ),
        automation_id=automation_id,
    )


def _status_is_current(db: Session, event: ProjectAutomationEvent) -> bool:
    item = db.get(LoopItem, event.subject_id)
    if (
        item is None
        or str(item.cloud_project_id) != event.project_id
        or not loop_datetime_value_is_unset(item.deleted_at)
        or item.status != event.payload.get("status")
    ):
        return False
    expected_sequence = event.payload.get("status_history_length")
    history = (item.metadata_json or {}).get("status_history", [])
    return expected_sequence is None or expected_sequence == len(history)


def _restore_event(
    row: ProjectIncomingEvent, hook: ProjectIncomingHook
) -> ProjectAutomationEvent:
    metadata = row.metadata_json or {}
    normalized = metadata["normalized_events"][0]
    subject = normalized["subject"]
    provider = metadata.get("creation_source")
    return ProjectAutomationEvent(
        event_type=normalized["event_type"],
        project_id=str(row.cloud_project_id),
        subject_id=str(subject["id"]),
        subject_type=subject["type"],
        source=(
            provider
            if normalized["event_type"] == "task.created"
            and provider in ("github", "gitlab")
            else "wework"
        ),
        internal=True,
        actor_user_id=metadata.get("actor_user_id"),
        payload=metadata["payload"],
        event_id=row.public_id,
        subscription_id=str(hook.id),
    )


def _finish_event(
    db: Session,
    row: ProjectIncomingEvent,
    *,
    status: str,
    reason: str | None = None,
    run_ids: list[str] | None = None,
) -> None:
    from app.services.project_incoming_hooks import project_incoming_hook_service

    project_incoming_hook_service._finish_event(
        db,
        str(row.id),
        status_value=status,
        normalized_events=(row.metadata_json or {}).get("normalized_events") or [],
        matched_runs=run_ids or [],
        reason=reason,
    )


@trace_async(
    span_name="project_automation.internal_event.process",
    tracer_name="backend.project_automation",
)
async def process_internal_event(
    db: Session, row: ProjectIncomingEvent, hook: ProjectIncomingHook
) -> int:
    """Restore a claimed internal event for the ordinary automation processor."""
    from app.services.project_automations import project_automation_processor

    event = _restore_event(row, hook)
    automation_id = (row.metadata_json or {}).get("automation_id")
    if event.event_type == "task.status_changed":
        if not _status_is_current(db, event):
            _finish_event(
                db,
                row,
                status="ignored",
                reason="Issue has left this status transition",
            )
            return 0
        if automation_id is None:
            matching = project_automation_processor.matching_rules(db, event)
            if len(matching) > 1:
                _finish_event(
                    db,
                    row,
                    status="unresolved",
                    reason="Multiple automations match this Issue",
                )
                return 0
            if matching:
                automation_id = str(matching[0].id)
    runs = await project_automation_processor.process_with_runs(
        db, event, automation_id=automation_id
    )
    run_ids = [str(run.id) for run in runs]
    _finish_event(
        db,
        row,
        status="processed",
        reason=None if run_ids else "No automation rule matched",
        run_ids=run_ids,
    )
    return len(runs)
