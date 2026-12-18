# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared catalog predicate for the Python and Rust collaboration stores."""

from importlib.resources import files

from sqlalchemy import literal_column
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

_MYSQL = files("shared").joinpath("data/collaboration-team.sql").read_text()
# SQLite exposes array elements as json_each.value. Its planner breaks ties
# by index creation order, so require a name lookup for each referenced Bot.
_SQLITE = (
    (
        _MYSQL[: _MYSQL.index("JSON_TABLE(")]
        + "json_each(kinds.json, '$.spec.members') AS member_ref "
        + _MYSQL[_MYSQL.index("CROSS JOIN kinds AS bot") :]
    )
    .replace("CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci", "TEXT)")
    .replace(
        "FROM kinds AS candidate",
        "FROM kinds AS candidate INDEXED BY idx_kinds_name_kind_ns_active",
    )
    .replace(
        "FROM kinds AS scoped",
        "FROM kinds AS scoped INDEXED BY idx_kinds_name_kind_ns_active",
    )
)


def supported_team(db: Session, *, direct_only: bool = False) -> ColumnElement:
    """The lightweight catalog can certify direct Shells without reading grants."""
    sql = _SQLITE if db.get_bind().dialect.name == "sqlite" else _MYSQL
    if direct_only:
        members, _, _ = sql.partition("LEFT JOIN namespace")
        _, _, blocked = sql.rpartition(") IN (")
        # Missing or empty types need the full lookup, even for a personal Shell.
        sql = (
            members
            + "WHERE COALESCE(personal.json ->> '$.spec.shellType', "
            + "personal.json ->> '$.spec.runtime', '') IN ('', "
            + blocked
        )
    return literal_column(sql)
