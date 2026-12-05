# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Record native project changes in their owning SQL transaction."""

import json
from typing import Literal

from sqlalchemy import text
from sqlalchemy.orm import Session

_ADVANCE_CLOCK = text(
    "INSERT INTO project_coordination_clock(project_id,last_seq) "
    "VALUES (:project,1) ON DUPLICATE KEY UPDATE last_seq=last_seq+1"
)
_WRITE_CHANGE = text(
    "INSERT INTO project_coordination_changes "
    "(project_id,source_kind,entity_id,issue_id,seq,removed) "
    "SELECT project_id,:kind,:entity,:issue,last_seq,:removed "
    "FROM project_coordination_clock WHERE project_id=:project "
    "ON DUPLICATE KEY UPDATE issue_id=:issue,seq=last_seq,"
    "removed=IF(:preserve_removal,project_coordination_changes.removed,:removed)"
)


def record_project_change(
    db: Session,
    project_id: str | int | None,
    kind: Literal["issue", "comment", "chat_comment"],
    entity_id: str,
    *,
    issue_id: str,
    removed: bool = False,
    preserve_removal: bool = False,
) -> None:
    """Publish a dirty key after the source row is written.

    Callers own both row locks and the commit. The shared InnoDB clock assigns
    the order in which transactions become visible to a bounded reader.
    """
    if not project_id or db.get_bind().dialect.name != "mysql":
        return
    project = str(project_id)
    db.execute(_ADVANCE_CLOCK, {"project": project})
    db.execute(
        _WRITE_CHANGE,
        {
            "project": project,
            "kind": kind,
            "entity": entity_id,
            "issue": issue_id,
            "removed": removed,
            "preserve_removal": preserve_removal,
        },
    )


_ADVANCE_ISSUE_BATCH = text(
    "INSERT INTO project_coordination_clock(project_id,last_seq) "
    "VALUES (:project,:size) ON DUPLICATE KEY UPDATE last_seq=last_seq+:size"
)
_WRITE_ISSUE_BATCH = text(
    "INSERT INTO project_coordination_changes "
    "(project_id,source_kind,entity_id,issue_id,seq,removed) "
    "SELECT clock.project_id,'issue',item.id,item.id,"
    "clock.last_seq-:size+item.ordinal,:removed "
    "FROM project_coordination_clock AS clock CROSS JOIN "
    """JSON_TABLE(:ids, '$[*]' COLUMNS(ordinal FOR ORDINALITY, """
    """id VARCHAR(64) PATH '$')) AS item WHERE clock.project_id=:project """
    "ON DUPLICATE KEY UPDATE seq=clock.last_seq-:size+item.ordinal,removed=:removed"
)


def record_project_issue_batch(
    db: Session, project_id: str | int, item_ids: list[str], *, removed: bool
) -> None:
    """Publish the keys of one already-written archive or restore subtree."""
    if not item_ids or db.get_bind().dialect.name != "mysql":
        return
    params = {"project": str(project_id), "size": len(item_ids)}
    db.execute(_ADVANCE_ISSUE_BATCH, params)
    db.execute(
        _WRITE_ISSUE_BATCH,
        {**params, "ids": json.dumps(item_ids), "removed": removed},
    )
