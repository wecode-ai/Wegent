"""Persist Issue wakeups independently of human notification preferences."""

import hashlib
import json
import logging

from sqlalchemy import Integer, case, cast, func, literal, select
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.db.timezone import MYSQL_SESSION_TIMEZONE_OFFSET
from app.models.delivery import (
    LoopNode,
    StandInIssueInbox,
    loop_unset_datetime_for_connection,
)
from app.services.device.identity import lock_device_owner
from app.services.project_chat.message_provenance import automation_depth_source
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)


@trace_sync("stand_in.issue_wakeup", tracer_name="backend.project_chat")
def enqueue_issue_wakeup(db: Session, *, user_id: int, payload: dict) -> None:
    """Use the shared node table and its parent/type/sequence index."""
    event_id = hashlib.sha256(
        f"stand-in:{user_id}:{json.dumps(payload, sort_keys=True)}".encode()
    ).hexdigest()
    # All writers lock the owning Issue before recipient inboxes.
    # Provider-owned Issues may have no local index row at all.
    issue_id = payload.get("itemId") or payload["personalIssueId"]
    if db.get(LoopNode, issue_id) is not None:
        db.query(LoopNode).filter_by(id=issue_id).with_for_update().one()
    lock_device_owner(db, user_id)
    inbox_id = f"stand-in-inbox:{user_id}"
    _insert_once(
        db,
        {
            "id": inbox_id,
            "resource_type": "stand_in_issue_inbox",
            "user_id": user_id,
            "next_item_number": 1,
        },
    )
    # A locking/current read observes the preceding writer even under MySQL RR.
    inbox = (
        db.query(StandInIssueInbox)
        .filter_by(id=inbox_id)
        .populate_existing()
        .with_for_update()
        .one()
    )
    sequence = inbox.next_item_number
    inbox.next_item_number = sequence + 1
    _insert_once(
        db,
        {
            "id": event_id,
            "resource_type": "stand_in_issue_event",
            "parent_id": inbox_id,
            "user_id": user_id,
            "sort_order": sequence,
            "metadata": payload,
        },
    )
    logger.info(
        "Stand-in Issue wakeup staged user_id=%s event_id=%s project_id=%s "
        "issue_id=%s assignment_id=%s comment_id=%s allocated_sequence=%s",
        user_id,
        event_id,
        payload.get("projectId"),
        issue_id,
        payload.get("assignmentId"),
        payload.get("commentId"),
        sequence,
    )


def _insert_once(db: Session, values: dict) -> None:
    table = LoopNode.__table__
    if db.get_bind().dialect.name == "sqlite":
        statement = (
            sqlite_insert(table)
            .values(**values)
            .on_conflict_do_nothing(index_elements=["id"])
        )
    else:
        statement = (
            mysql_insert(table)
            .values(**values)
            .on_duplicate_key_update(id=values["id"])
        )
    db.execute(statement)


def enqueue_comment_event(
    db: Session,
    *,
    project_id: str,
    issue_id: str,
    comment_id: str,
    sender_type: str,
    metadata: dict,
) -> None:
    """Stage the comment in the same transaction as the existing Issue write."""
    scopes = [("issue", issue_id)]
    if project_id:
        scopes.append(("project", project_id))
    table = LoopNode.__table__
    sqlite = db.get_bind().dialect.name == "sqlite"
    unset_dates = {
        field: loop_unset_datetime_for_connection(db.connection(), field)
        for field in ("due_at", "deleted_at")
    }
    # Journal timestamps follow the database datetime convention, even when
    # the current MySQL connection uses a different session time zone.
    timestamp = (
        func.now()
        if sqlite
        else func.convert_tz(
            func.utc_timestamp(6), "+00:00", MYSQL_SESSION_TIMEZONE_OFFSET
        )
    )
    source = automation_depth_source(sender_type, metadata)
    stream_ids = [
        hashlib.sha256(f"stand-in-comment-stream:{kind}:{scope}".encode()).hexdigest()
        for kind, scope in scopes
    ]

    def depth_of(column: ColumnElement) -> ColumnElement:
        extracted = func.json_extract(column, "$.automationDepth")
        if not sqlite:
            extracted = func.json_unquote(extracted)
        return func.coalesce(cast(extracted, Integer), 0)

    # Keep the existing Issue -> Issue stream -> Project stream lock order.
    # Increment and update the chain depth in the same write.
    insert = sqlite_insert if sqlite else mysql_insert
    for index, stream_id in enumerate(stream_ids):
        issue = index == 0
        updates = {"next_item_number": table.c.next_item_number + 1}
        if issue:
            previous = depth_of(table.c.metadata)
            depth = previous
            if source == "human":
                depth = 0
            elif source == "ai":
                capped = func.min if sqlite else func.least
                depth = capped(4, previous + 1)
            updates["metadata"] = func.json_set(
                func.coalesce(table.c.metadata, func.json_object()),
                "$.automationDepth",
                depth,
            )
            updates["updated_at"] = timestamp
        stream = insert(table).values(
            id=stream_id,
            resource_type="stand_in_comment_stream",
            next_item_number=2,
            metadata={"automationDepth": int(source == "ai")} if issue else {},
            created_at=timestamp,
            updated_at=timestamp,
            **unset_dates,
        )
        if sqlite:
            stream = stream.on_conflict_do_update(
                index_elements=["id"],
                set_=updates,
            )
        else:
            stream = stream.on_duplicate_key_update(**updates)
        db.execute(stream)

    event_ids = [
        hashlib.sha256(
            f"stand-in-comment-event:{stream_id}:{comment_id}".encode()
        ).hexdigest()
        for stream_id in stream_ids
    ]
    stream = table.alias("s")
    issue_stream = table.alias("i")
    # INSERT SELECT obtains the current stream values even when an earlier
    # permission query opened a REPEATABLE READ snapshot. Both streams have
    # already been locked by their upserts.
    event_rows = (
        select(
            case((stream.c.id == issue_stream.c.id, event_ids[0]), else_=event_ids[-1]),
            literal("stand_in_comment_event"),
            stream.c.id,
            func.json_object(
                "commentId",
                comment_id,
                "automationDepth",
                depth_of(issue_stream.c.metadata),
            ),
            stream.c.next_item_number - 1,
            timestamp,
            timestamp,
            *(literal(value) for value in unset_dates.values()),
        )
        .select_from(stream.join(issue_stream, issue_stream.c.id == stream_ids[0]))
        .where(
            stream.c.id.in_(stream_ids),
            stream.c.resource_type == "stand_in_comment_stream",
            issue_stream.c.resource_type == "stand_in_comment_stream",
        )
    )
    events = insert(table).from_select(
        [
            "id",
            "resource_type",
            "parent_id",
            "metadata",
            "sort_order",
            "created_at",
            "updated_at",
            *unset_dates,
        ],
        event_rows,
    )
    if sqlite:
        events = events.on_conflict_do_nothing(index_elements=["id"])
    else:
        events = events.on_duplicate_key_update(id=table.c.id)
    db.execute(events)
