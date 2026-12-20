# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Transaction-local reverse lookup for GitHub Issue task bindings."""

from __future__ import annotations

import json
from collections import defaultdict
from hashlib import sha256
from typing import Any, Callable, Mapping

from fastapi import HTTPException, status
from sqlalchemy import and_, case, func, select
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.models.delivery import (
    CloudProject,
    LoopItemChangeRequestIndex,
    LoopItemTaskBinding,
    LoopNode,
    ProjectAutomationRule,
    ProjectAutomationRun,
    ProjectIncomingEvent,
    adapt_loop_node_values_for_dialect,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
    loop_node_non_nullable_attributes,
    loop_unset_datetime_for_connection,
)
from app.services.project_event_wakeup import NATIVE_QUEUED, READY_RECEIPT_PREFIX

ChangeRequestKey = tuple[str, str, str, int | None]
Identity = Callable[[Mapping[str, Any]], ChangeRequestKey]
READY_MARKER_POSITION = -2
_PAGE_SIZE = 200


def requires_exact_head(metadata: Mapping[str, Any]) -> bool:
    event = metadata.get("event_type")
    if event == "change_request.checks_completed":
        return True
    config = metadata.get("event_config")
    return (
        event in ("change_request.checks_failed", "change_request.merge_conflict")
        and isinstance(config, dict)
        and config.get("require_head_match") is True
    )


def requires_rust_check_rule(metadata: Mapping[str, Any]) -> bool:
    """The Python processor cannot verify an exact webhook revision."""
    config = metadata.get("event_config")
    return requires_exact_head(metadata) or (
        metadata.get("event_type") == "change_request.checks_failed"
        and isinstance(config, dict)
        and bool(config.get("excluded_check_apps"))
    )


def python_owns_incoming_event() -> ColumnElement[bool]:
    """Leave exact GitHub deliveries for the Rust worker, including mixed rules."""
    event = ProjectIncomingEvent
    rules = LoopNode.__table__.alias("webhook_rule")
    rule = rules.c
    name = func.lower(
        func.trim(event.metadata_json["headers"]["x-github-event"].as_string())
    )
    # Keep these prefixes in sync with project_change_requests::rule_route.
    prefix = case(
        (name == "pull_request", "pr-webhook:conflict:"),
        (name.in_(("check_run", "check_suite", "workflow_run")), "pr-webhook:check:"),
    )
    routed = (
        select(1)
        .with_hint(rules, "FORCE INDEX (idx_loop_items_project_path)", "mysql")
        .where(
            event.source == "github",
            event.metadata_json["collection_mode"].as_string() == "webhook",
            rule.cloud_project_id == event.cloud_project_id,
            rule.path == prefix + event.parent_id,
            rule.resource_type == "automation_rule",
            rule.status == "enabled",
            loop_datetime_is_unset(rule.deleted_at),
        )
        .correlate(LoopNode.__table__)
        .exists()
    )
    # A waiter has to pass its wake-up to the next project even when the
    # original rule is disabled. Only the native worker manages that queue.
    return and_(
        ~routed,
        event.metadata_json["check_retry"].as_string().is_(None),
        event.metadata_json["continuation_active"].as_string().is_(None),
        event.metadata_json["continuation_wait"].as_string().is_(None),
    )


def requeue_check_retry(
    db: Session, rule: ProjectAutomationRule, run: ProjectAutomationRun
) -> bool:
    """Only the Rust worker can reauthorize this run on its original receipt."""
    rule_meta = rule.metadata_json or {}
    metadata = run.metadata_json or {}
    event = metadata.get("event")
    target = metadata.get("execution_target")
    exact = requires_exact_head(rule_meta)
    if not exact and not (
        isinstance(event, dict)
        and event.get("source") == "github"
        and "receipt_id" in event
    ):
        return False
    if (
        not exact
        or rule.status != "enabled"
        or not isinstance(event, dict)
        or not isinstance(target, dict)
        or event.get("source") != "github"
        or event.get("rule_version") != rule.version
        or not event.get("receipt_id")
        or not target.get("binding_id")
        or not target.get("binding_version")
        or not run.public_id
    ):
        raise ValueError("The original GitHub event or rule version is unavailable")
    receipt = (
        db.query(ProjectIncomingEvent)
        .filter(
            ProjectIncomingEvent.id == event["receipt_id"],
            ProjectIncomingEvent.cloud_project_id == run.cloud_project_id,
            ProjectIncomingEvent.parent_id == event.get("subscription_id"),
            ProjectIncomingEvent.source == "github",
            ProjectIncomingEvent.status == "processed",
            loop_datetime_is_unset(ProjectIncomingEvent.deleted_at),
        )
        .populate_existing()
        .with_for_update()
        .one_or_none()
    )
    stored = (receipt.metadata_json or {}) if receipt else {}
    if (
        not receipt
        or stored.get("collection_mode") != "webhook"
        or not isinstance(stored.get("payload"), dict)
        or run.id not in (stored.get("matched_runs") or [])
    ):
        raise ValueError(
            "The original GitHub delivery is unavailable or already queued"
        )
    receipt.metadata_json = {
        **stored,
        "attempt_count": 0,
        "check_retry": {
            "rule_id": rule.id,
            "run_id": run.id,
            "version": run.version + 1,
        },
    }
    receipt.status = NATIVE_QUEUED
    receipt.storage_prefix = READY_RECEIPT_PREFIX + str(receipt.id)
    receipt.version += 1
    return True


def index_key(project: str, identity: ChangeRequestKey) -> str:
    # Keep the wire format in sync with project-scheduler/src/events/checks.rs.
    key = json.dumps(
        ["project-change-request-v1", project, *identity],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return sha256(key.encode()).hexdigest()[:36]


def project_marker(project: str) -> str:
    return index_key(project, ("github", "", "", None))


def receipt_path(key: str, head: str | None) -> str | None:
    """Matches Revision::lookup on the existing (cloud_project_id, path) index."""
    if not head or len(head) not in (40, 64):
        return None
    return f"pr-wait:{key}:{head.lower()}"


def owners(index: LoopItemChangeRequestIndex) -> set[str]:
    if index.parent_id != index.cloud_project_id:
        return {index.parent_id}
    return set((index.metadata_json or {}).get("candidates", []))


def _seed_page(
    db: Session,
    project: str,
    entries: dict[str, list[tuple[str, int]]],
    defaults: dict[str, Any],
) -> None:
    if not entries:
        return
    # A duplicate can straddle pages. Never let the last entry silently win.
    existing = {
        row.public_id: row
        for row in db.query(LoopItemChangeRequestIndex).filter(
            LoopItemChangeRequestIndex.cloud_project_id == project,
            LoopItemChangeRequestIndex.public_id.in_(entries.keys()),
        )
    }
    inserts = []
    for key, locations in entries.items():
        index = existing.get(key)
        if index is None:
            row = dict(defaults, id=f"pr:{key}", public_id=key, metadata={})
            if len(locations) == 1:
                row["parent_id"], row["sort_order"] = locations[0]
            else:
                row["metadata"] = {
                    "candidates": sorted({owner for owner, _ in locations})
                }
            inserts.append(row)
            continue
        candidates = owners(index)
        candidates.update(owner for owner, _ in locations)
        index.parent_id = project
        index.sort_order = -1
        index.metadata_json = {"candidates": sorted(candidates)}
    if inserts:
        db.execute(LoopNode.__table__.insert(), inserts)
    db.flush()


def _seed_legacy(db: Session, project: str, identity: Identity) -> None:
    """One read-only projection of legacy links, bounded by primary-key pages."""
    binding = LoopItemTaskBinding
    defaults = _index_values(db, project)
    cursor = ""
    candidates = (
        db.query(binding.id, binding.metadata_json["change_requests"])
        # InnoDB appends the primary key to this index. A resource_type-only
        # plan would rescan and sort every project's executions on each page.
        .with_hint(binding, "FORCE INDEX (idx_loop_items_project_type)", "mysql")
        .filter(
            binding.cloud_project_id == project,
            loop_datetime_is_unset(binding.deleted_at),
            loop_datetime_is_unset(binding.unlinked_at),
            func.json_extract(binding.metadata_json, "$.change_requests").isnot(None),
        )
        .order_by(binding.id)
    )
    while page := candidates.filter(binding.id > cursor).limit(_PAGE_SIZE).all():
        entries: dict[str, list[tuple[str, int]]] = defaultdict(list)
        for owner, requests in page:
            if not isinstance(requests, list):
                continue
            for position, request in enumerate(requests):
                if isinstance(request, dict) and request.get("provider") == "github":
                    key = index_key(project, identity(request))
                    entries[key].append((owner, position))
        # Passing NOW() in the VALUES list disables PyMySQL's multi-row
        # insert. Bind one database timestamp for all non-empty pages.
        if entries and "created_at" not in defaults:
            timestamp = db.query(func.now()).scalar()
            defaults.update(created_at=timestamp, updated_at=timestamp)
        _seed_page(db, project, entries, defaults)
        cursor = page[-1][0]
        if len(page) < _PAGE_SIZE:
            break


def initialize_project_index(
    db: Session, project: str, marker: str, identity: Identity
) -> bool:
    """Build the legacy projection once, within the caller's transaction."""
    # Serialize first use on a private index row, never an exclusive lock on
    # the project. Recheck after waiting for a concurrent writer or backfill.
    project_id = (
        db.query(CloudProject.id)
        .filter(
            CloudProject.id == project, loop_datetime_is_unset(CloudProject.deleted_at)
        )
        .scalar()
    )
    if project_id is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Task binding not found")
    _reserve(db, project, marker)
    ready = (
        db.query(LoopItemChangeRequestIndex)
        .filter(
            LoopItemChangeRequestIndex.cloud_project_id == project,
            LoopItemChangeRequestIndex.public_id == marker,
        )
        .populate_existing()
        .with_for_update()
        .one_or_none()
    )
    if ready is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "Invalid change request index")
    if ready.sort_order == READY_MARKER_POSITION and loop_datetime_value_is_unset(
        ready.deleted_at
    ):
        return False
    _seed_legacy(db, project, identity)
    ready.sort_order = READY_MARKER_POSITION
    if not loop_datetime_value_is_unset(ready.deleted_at):
        ready.deleted_at = loop_unset_datetime_for_connection(
            db.connection(), "deleted_at"
        )
    db.flush()
    return True


def _index_values(db: Session, project: str) -> dict[str, Any]:
    connection = db.connection()
    required = loop_node_non_nullable_attributes(connection)
    attributes = adapt_loop_node_values_for_dialect(
        dict.fromkeys(required), connection.dialect.name, required
    )
    values = {
        getattr(LoopNode, name).property.columns[0].name: value
        for name, value in attributes.items()
    }
    values.update(
        resource_type="change_request_index",
        cloud_project_id=project,
        parent_id=project,
        sort_order=-1,
    )
    return values


def _reserve(db: Session, project: str, key: str) -> None:
    # A locking SELECT for a missing key would allow competing gap locks.
    # Contenders must meet on the same primary key, before InnoDB allocates
    # distinct provisional rows and tries to lock the unique public_id.
    table = LoopNode.__table__
    values = dict(_index_values(db, project), id=f"pr:{key}", public_id=key)
    if db.get_bind().dialect.name == "sqlite":
        insert = sqlite_insert(table).values(**values).on_conflict_do_nothing()
    else:
        insert = (
            mysql_insert(table).values(**values).on_duplicate_key_update(id=table.c.id)
        )
    db.execute(insert)


def lock_index(
    db: Session, binding: LoopItemTaskBinding, key: str, identity: Identity
) -> LoopItemChangeRequestIndex:
    project = str(binding.cloud_project_id)
    marker = project_marker(project)
    model = LoopItemChangeRequestIndex
    present = {
        public_id
        for public_id, position in db.query(model.public_id, model.sort_order).filter(
            model.cloud_project_id == project,
            model.public_id.in_((marker, key)),
            loop_datetime_is_unset(model.deleted_at),
        )
        if public_id != marker or position == READY_MARKER_POSITION
    }
    if marker not in present:
        initialize_project_index(db, project, marker, identity)
    if key not in present:
        _reserve(db, project, key)
    index = (
        db.query(model)
        .filter(model.cloud_project_id == project, model.public_id == key)
        .populate_existing()
        .with_for_update()
        .one_or_none()
    )
    if index is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "Invalid change request index")
    return index


def point_to_binding(
    db: Session,
    index: LoopItemChangeRequestIndex,
    binding: LoopItemTaskBinding,
    position: int,
) -> None:
    deleted = not loop_datetime_value_is_unset(index.deleted_at)
    if index.parent_id == binding.id and index.sort_order == position and not deleted:
        return
    index.parent_id = binding.id
    index.sort_order = position
    index.metadata_json = {}
    if deleted:
        index.deleted_at = loop_unset_datetime_for_connection(
            db.connection(), "deleted_at"
        )
    index.version += 1
