# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Populate automation routes and GitHub binding indexes after writer rollout."""

import argparse
import sys
from typing import Any

from sqlalchemy import and_, case, select, update
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.sql import ColumnElement

from app.models.delivery import (
    LoopItemChangeRequestIndex,
    LoopNode,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
)
from app.services.project_automation_domain import subscription_rule_path
from app.services.project_change_request_bindings import (
    project_change_request_binding_service,
)
from app.services.project_change_request_index import (
    READY_MARKER_POSITION,
    initialize_project_index,
    project_marker,
    requires_rust_check_rule,
)
from app.services.project_event_sources import supported_event_type

_PAGE_SIZE = 128


def _route(metadata: dict[str, Any], enabled: bool) -> str | None:
    """Never promote a legacy rule to exact-head consumption or guess its hook."""
    if metadata.get("trigger_type") == "schedule":
        return ""
    event = metadata.get("event_type")
    if (
        metadata.get("trigger_type") != "event"
        or not isinstance(event, str)
        or not supported_event_type(event)
        or requires_rust_check_rule(metadata)
    ):
        return None
    if event.startswith("task."):
        return ""
    config = metadata.get("event_config")
    if (
        not isinstance(config, dict)
        or config.get("require_head_match", False) is not False
    ):
        return None
    subscription = config.get("subscription_id")
    # Old writers also stored numeric hook IDs. Zero was an unscoped rule.
    if type(subscription) is int and subscription > 0:
        subscription = str(subscription)
    if not isinstance(subscription, str) or not subscription.strip():
        return None
    if len(subscription) > 64 or subscription != subscription.strip():
        return None
    return subscription_rule_path(event, subscription) if enabled else ""


def backfill_page(db: Session, after: str, *, apply: bool) -> tuple[str | None, int]:
    table = LoopNode.__table__
    row = table.c
    # Page the (resource_type, primary key) index before checking sparse fields.
    # Recheck the version and old keys in the write, so an edit always wins.
    page = db.execute(
        select(
            row.id,
            row.cloud_project_id,
            row.parent_id,
            row.path,
            row.status,
            row.version,
            row.metadata,
            row.deleted_at,
        )
        .with_hint(table, "FORCE INDEX (ix_loop_items_resource_type)", "mysql")
        .where(row.resource_type == "automation_rule", row.id > after)
        .order_by(row.id)
        .limit(_PAGE_SIZE)
    ).all()
    cursor = page[-1].id if len(page) == _PAGE_SIZE else None
    routes: dict[str, str] = {}
    unchanged: dict[str, ColumnElement[bool]] = {}
    for item in page:
        if (
            item.parent_id
            or item.path
            or not item.cloud_project_id
            or not loop_datetime_value_is_unset(item.deleted_at)
            or item.status not in {"enabled", "disabled"}
            or not isinstance(item.metadata, dict)
        ):
            continue
        path = _route(item.metadata, item.status == "enabled")
        if path is not None:
            routes[item.id] = path
            if apply:
                unchanged[item.id] = and_(
                    row.version == item.version,
                    row.status == item.status,
                    row.cloud_project_id == item.cloud_project_id,
                    row.parent_id == item.parent_id,
                    row.path == item.path,
                )
    if not apply or not routes:
        return cursor, len(routes)
    result = db.execute(
        update(table)
        .where(
            row.resource_type == "automation_rule",
            # Keep the primary key as the only range. MySQL expands a second
            # tuple IN against all IDs while planning the update.
            row.id.in_(routes.keys()),
            case(unchanged, value=row.id),
            loop_datetime_is_unset(row.deleted_at),
        )
        .values(
            parent_id=row.cloud_project_id,
            path=case(routes, value=row.id, else_=row.path),
            updated_at=row.updated_at,
        )
    )
    return cursor, result.rowcount


def _binding_projects(db: Session, after: str) -> tuple[str | None, dict[str, str]]:
    # Discover projects independently of their rules. An active task can have
    # legacy GitHub links even if no automation was ever configured.
    table = LoopNode.__table__
    binding = table.alias("binding")
    has_binding = (
        select(1)
        .with_hint(binding, "FORCE INDEX (idx_loop_items_project_type)", "mysql")
        .where(
            binding.c.cloud_project_id == table.c.id,
            binding.c.resource_type == "execution",
            loop_datetime_is_unset(binding.c.deleted_at),
            loop_datetime_is_unset(binding.c.unlinked_at),
        )
        .exists()
    )
    page = db.execute(
        select(table.c.id, has_binding)
        .with_hint(table, "FORCE INDEX (ix_loop_items_resource_type)", "mysql")
        .where(
            table.c.resource_type == "project",
            table.c.id > after,
            loop_datetime_is_unset(table.c.deleted_at),
        )
        .order_by(table.c.id)
        .limit(_PAGE_SIZE)
    ).all()
    cursor = page[-1].id if len(page) == _PAGE_SIZE else None
    pending = {project: project_marker(project) for project, active in page if active}
    if pending:
        index = LoopItemChangeRequestIndex
        for project, marker in db.query(index.cloud_project_id, index.public_id).filter(
            index.public_id.in_(pending.values()),
            index.sort_order == READY_MARKER_POSITION,
            loop_datetime_is_unset(index.deleted_at),
        ):
            if pending.get(project) == marker:
                del pending[project]
    return cursor, pending


def backfill_binding_indexes(
    sessions: sessionmaker[Session], *, apply: bool
) -> tuple[int, int]:
    """Commit each project independently of other projects and future claims."""
    cursor: str | None = ""
    count = failed = 0
    while cursor is not None:
        with sessions.begin() as db:
            cursor, pending = _binding_projects(db, cursor)
        if not apply:
            count += len(pending)
            continue
        for project, marker in pending.items():
            try:
                with sessions.begin() as db:
                    created = initialize_project_index(
                        db,
                        project,
                        marker,
                        project_change_request_binding_service.identity,
                    )
                count += int(created)
            except Exception as exc:
                # Database errors may contain the original binding metadata.
                print(
                    f"Failed to index project {project!r} ({type(exc).__name__})",
                    file=sys.stderr,
                )
                failed += 1
    return count, failed


def main() -> None:
    from app.db.session import SessionLocal

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Write the lookup keys")
    args = parser.parse_args()
    cursor: str | None = ""
    count = 0
    while cursor is not None:
        with SessionLocal.begin() as db:
            cursor, matched = backfill_page(db, cursor, apply=args.apply)
        count += matched
    print(f"{'Updated' if args.apply else 'Would update'} {count} automation rules")
    indexed, failed = backfill_binding_indexes(SessionLocal, apply=args.apply)
    print(f"{'Indexed' if args.apply else 'Would index'} {indexed} projects")
    if failed:
        raise SystemExit(f"Failed to index {failed} projects")


if __name__ == "__main__":
    main()
