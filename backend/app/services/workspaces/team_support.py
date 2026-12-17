# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared catalog predicate for the Python and Rust collaboration stores."""

from importlib.resources import files

from sqlalchemy import text
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import TextClause

_PREDICATE = files("shared").joinpath("data/collaboration-team.sql").read_text()


def supported_team(db: Session) -> TextClause:
    """Check member Shell types in the catalog query without fetching credentials."""
    if db.get_bind().dialect.name == "sqlite":
        # SQLite exposes an array element as json_each.value.
        start = _PREDICATE.index("JSON_TABLE(")
        end = _PREDICATE.index(" AS member_ref")
        return text(
            _PREDICATE[:start]
            + "json_each(kinds.json, '$.spec.members')"
            + _PREDICATE[end:]
        )
    return text(_PREDICATE)
