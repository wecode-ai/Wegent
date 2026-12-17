# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared catalog predicate for the Python and Rust collaboration stores."""

from importlib.resources import files

from sqlalchemy import text
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import TextClause

_SQL = files("shared").joinpath("data/collaboration-team.sql").read_text()
_MYSQL = text(_SQL)
# SQLite exposes array elements as json_each.value. Its planner breaks ties
# by index creation order, so require a name lookup for each referenced Bot.
_SQLITE = text(
    _SQL[: _SQL.index("JSON_TABLE(")]
    + "json_each(kinds.json, '$.spec.members') AS member_ref "
    + "CROSS JOIN kinds AS bot INDEXED BY idx_kinds_name_kind_ns_active "
    + _SQL[_SQL.index("ON bot.name") :]
)


def supported_team(db: Session) -> TextClause:
    """Check member Shell types in the catalog query without fetching credentials."""
    return _SQLITE if db.get_bind().dialect.name == "sqlite" else _MYSQL
