# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Indexed substring search projections for canonical skills and team bindings."""

import re
from typing import Any

from sqlalchemy import (
    Column,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Table,
    Text,
    event,
    inspect,
    select,
)
from sqlalchemy.dialects.mysql import LONGTEXT, VARBINARY
from sqlalchemy.engine import Connection

from app.models.kind import Kind

PREFIX_LENGTH = 12
metadata = Kind.metadata

documents = Table(
    "skill_search_documents",
    metadata,
    Column(
        "skill_id",
        Integer,
        ForeignKey("kinds.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("search_text", Text().with_variant(LONGTEXT(), "mysql"), nullable=False),
    mysql_engine="InnoDB",
    mysql_charset="utf8mb4",
    mysql_collate="utf8mb4_bin",
)
prefixes = Table(
    "skill_search_prefixes",
    metadata,
    Column(
        "prefix",
        LargeBinary().with_variant(VARBINARY(PREFIX_LENGTH * 4), "mysql"),
        primary_key=True,
    ),
    Column(
        "skill_id",
        Integer,
        ForeignKey("skill_search_documents.skill_id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Index("ix_skill_search_prefixes_skill", "skill_id"),
    mysql_engine="InnoDB",
)
bindings = Table(
    "skill_search_bindings",
    metadata,
    Column(
        "binding_id",
        Integer,
        ForeignKey("kinds.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("skill_id", Integer, nullable=False, index=True),
    mysql_engine="InnoDB",
)
SEARCH_TABLES = (documents, prefixes, bindings)


def _mapping(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _scalar(value: Any) -> str | None:
    if isinstance(value, bool):
        return str(int(value))
    return str(value) if isinstance(value, (str, int, float)) else None


def _sqlite_document(name: str, user_id: int, payload: Any) -> str:
    spec = _mapping(_mapping(payload).get("spec"))
    metadata = _mapping(_mapping(payload).get("metadata"))
    fields = [
        name,
        (
            (
                _scalar(_mapping(spec.get("capability")).get("displayName"))
                if user_id
                else None
            )
            or _scalar(spec.get("displayName"))
            or _scalar(metadata.get("displayName"))
            or name
        ),
        _scalar(spec.get("description")),
        _scalar(spec.get("author")),
    ]
    tags = spec.get("tags")
    if isinstance(tags, list):
        fields.extend(_scalar(tag) for tag in tags)
    return " ".join(field for field in fields if field is not None).lower()


def _sqlite_binding_id(namespace: str, payload: Any) -> int | None:
    spec = _mapping(_mapping(payload).get("spec"))
    if spec.get("targetType") != "group" or spec.get("targetId") != namespace:
        return None
    ref = _mapping(spec.get("skillRef"))
    value = ref.get("skillId")
    if value is None:
        value = ref.get("skill_id")
    if isinstance(value, (int, float)):
        result = int(value)
    elif isinstance(value, str) and re.fullmatch(r"\+?[0-9]+", value.strip(" ")):
        digits = value.strip(" ").lstrip("+0")
        if len(digits) > 10:
            return None
        result = int(digits or "0")
    else:
        return None
    return result if 0 < result <= 2147483647 else None


def refresh_sqlite(
    connection: Connection,
    kind_id: int,
    kind: str,
    name: str,
    user_id: int,
    namespace: str,
    payload: Any,
) -> None:
    """Keep SQLite's search projection in the same transaction as the resource."""
    if kind == "Skill":
        search_text = _sqlite_document(name, user_id, payload)
        previous = connection.scalar(
            select(documents.c.search_text).where(documents.c.skill_id == kind_id)
        )
        if previous == search_text:
            return
        connection.execute(prefixes.delete().where(prefixes.c.skill_id == kind_id))
        connection.execute(documents.delete().where(documents.c.skill_id == kind_id))
        connection.execute(
            documents.insert(), {"skill_id": kind_id, "search_text": search_text}
        )
        terms = {
            search_text[position : position + PREFIX_LENGTH].encode()
            for position in range(len(search_text))
        }
        if terms:
            connection.execute(
                prefixes.insert(),
                [{"prefix": term, "skill_id": kind_id} for term in terms],
            )
    elif kind == "SkillBinding":
        connection.execute(bindings.delete().where(bindings.c.binding_id == kind_id))
        skill_id = _sqlite_binding_id(namespace, payload)
        if skill_id is not None:
            connection.execute(
                bindings.insert(), {"binding_id": kind_id, "skill_id": skill_id}
            )


def _refresh_search(connection: Connection, target: Kind) -> None:
    if not target.is_active:
        table = documents if target.kind == "Skill" else bindings
        key = table.c.skill_id if target.kind == "Skill" else table.c.binding_id
        if connection.dialect.name == "sqlite" and target.kind == "Skill":
            connection.execute(
                prefixes.delete().where(prefixes.c.skill_id == target.id)
            )
        connection.execute(table.delete().where(key == target.id))
        return
    if connection.dialect.name == "mysql":
        from app.db.skill_search_schema import (
            MYSQL_REFRESH_PREFIXES,
            MYSQL_REPLACE_BINDING,
            MYSQL_UPDATE_DOCUMENT,
        )

        statements = MYSQL_REPLACE_BINDING
        if target.kind == "Skill":
            changed = connection.exec_driver_sql(MYSQL_UPDATE_DOCUMENT, (target.id,))
            statements = MYSQL_REFRESH_PREFIXES if changed.rowcount else ()
        for statement in statements:
            connection.exec_driver_sql(statement, (target.id,))
    else:
        refresh_sqlite(
            connection,
            target.id,
            target.kind,
            target.name,
            target.user_id,
            target.namespace,
            target.json,
        )


@event.listens_for(Kind, "after_insert")
def _index_skill_insert(_mapper, connection: Connection, target: Kind) -> None:
    if _is_search_resource(target):
        _refresh_search(connection, target)


@event.listens_for(Kind, "after_update")
def _index_skill_update(_mapper, connection: Connection, target: Kind) -> None:
    if not _is_search_resource(target):
        return
    attrs = inspect(target).attrs
    fields = ("json", "name", "user_id", "namespace", "is_active")
    if any(attrs[field].history.has_changes() for field in fields):
        _refresh_search(connection, target)


def _is_search_resource(target: Kind) -> bool:
    # Personal defaults live in the reserved default namespace.
    return target.kind == "Skill" or (
        target.kind == "SkillBinding" and target.namespace != "default"
    )
