# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""MySQL search projection DDL and backfill shared with the native migrator."""

from sqlalchemy import select
from sqlalchemy.engine import Connection

from app.models.kind import Kind
from app.models.skill_search import PREFIX_LENGTH, SEARCH_TABLES, refresh_sqlite


def _json_text(row: str, path: str) -> str:
    value = f"JSON_EXTRACT({row}.json, '$.{path}')"
    return f"CASE WHEN JSON_TYPE({value}) IN ('STRING','INTEGER','DOUBLE','DECIMAL','BOOLEAN') THEN JSON_UNQUOTE({value}) END"


def _document(row: str) -> str:
    def display_name(path: str) -> str:
        return f"NULLIF({_json_text(row, path)}, '')"

    tags = f"JSON_EXTRACT({row}.json, '$.spec.tags')"
    tag_text = f"""(
        SELECT GROUP_CONCAT(tag.value ORDER BY tag.position SEPARATOR ' ')
        FROM JSON_TABLE(IF(JSON_TYPE({tags}) = 'ARRAY', {tags}, JSON_ARRAY()),
          '$[*]' COLUMNS (position FOR ORDINALITY, value LONGTEXT PATH '$')) AS tag
    )"""
    return f"""LOWER(CONCAT_WS(' ', {row}.name, COALESCE(
        IF({row}.user_id <> 0, {display_name('spec.capability.displayName')}, NULL),
        {display_name('spec.displayName')}, {display_name('metadata.displayName')}, {row}.name),
        {_json_text(row, 'spec.description')}, {_json_text(row, 'spec.author')}, {tag_text}))"""


def _binding_id(row: str) -> str:
    def ref(field: str) -> str:
        return f"JSON_EXTRACT({row}.json, '$.spec.skillRef.{field}')"

    legacy = f"""CASE WHEN {ref('skillId')} IS NULL OR JSON_TYPE({ref('skillId')}) = 'NULL'
        THEN {ref('skill_id')} ELSE {ref('skillId')} END"""
    source_key = f"TRIM(JSON_UNQUOTE({legacy}))"
    return f"""CASE
        WHEN JSON_TYPE({legacy}) IN ('DOUBLE','DECIMAL')
            THEN TRUNCATE({source_key}, 0)
        WHEN {source_key} REGEXP '^[+]?[0-9]+$'
            THEN CAST({source_key} AS DECIMAL(65, 0))
        END"""


def _binding_select(row: str, source: str, where: str) -> str:
    return f"""INSERT INTO skill_search_bindings (binding_id, skill_id)
        SELECT matched.binding_id, matched.skill_id
        FROM (
            SELECT {row}.id AS binding_id, {_binding_id(row)} AS skill_id {source}
            WHERE {where}
              AND BINARY ({_json_text(row, 'spec.targetType')}) = BINARY 'group'
              AND BINARY ({_json_text(row, 'spec.targetId')}) = BINARY {row}.namespace
        ) AS matched
        WHERE matched.skill_id BETWEEN 1 AND 2147483647
        ON DUPLICATE KEY UPDATE binding_id = skill_search_bindings.binding_id"""


def _prefix_insert(condition: str = "TRUE") -> str:
    return f"""INSERT INTO skill_search_prefixes (prefix, skill_id)
        SELECT DISTINCT BINARY SUBSTRING(doc.search_text, positions.pos, {PREFIX_LENGTH}), doc.skill_id
        FROM skill_search_documents AS doc
        JOIN JSON_TABLE(CONCAT('[0', REPEAT(',0', CHAR_LENGTH(doc.search_text) - 1), ']'),
            '$[*]' COLUMNS (pos FOR ORDINALITY)) AS positions
        WHERE {condition}
        ON DUPLICATE KEY UPDATE skill_id = skill_search_prefixes.skill_id"""


def _document_insert(condition: str) -> str:
    return f"""INSERT INTO skill_search_documents (skill_id, search_text)
        SELECT /*+ SET_VAR(group_concat_max_len=4294967295) */ proposed.skill_id, proposed.search_text
        FROM (
            SELECT kinds.id AS skill_id, {_document('kinds')} AS search_text
            FROM kinds WHERE kinds.is_active IS TRUE AND {condition}
            LIMIT 18446744073709551615
        ) AS proposed
        LEFT JOIN skill_search_documents AS doc USING (skill_id)
        WHERE doc.skill_id IS NULL OR BINARY doc.search_text <> BINARY proposed.search_text
        ON DUPLICATE KEY UPDATE search_text = proposed.search_text"""


SEARCH_BATCH = """SELECT id FROM kinds FORCE INDEX (PRIMARY)
    WHERE id > %s AND kind IN ('Skill', 'SkillBinding') ORDER BY id LIMIT 500"""


def _batch_range(column: str) -> str:
    return f"{column} > %s AND {column} <= %s"


MYSQL_BACKFILL = (
    f"DELETE FROM skill_search_documents WHERE {_batch_range('skill_id')}",
    f"DELETE FROM skill_search_bindings WHERE {_batch_range('binding_id')}",
    _document_insert(f"kinds.kind = 'Skill' AND {_batch_range('kinds.id')}"),
    _prefix_insert(_batch_range("doc.skill_id")),
    _binding_select(
        "kinds",
        "FROM kinds",
        f"kinds.kind = 'SkillBinding' AND kinds.is_active IS TRUE AND {_batch_range('kinds.id')}",
    ),
)


MYSQL_UPDATE_DOCUMENT = _document_insert("kinds.id = %s")
MYSQL_REFRESH_PREFIXES = (
    "DELETE FROM skill_search_prefixes WHERE skill_id = %s",
    _prefix_insert("doc.skill_id = %s"),
)
MYSQL_REPLACE_BINDING = (
    "DELETE FROM skill_search_bindings WHERE binding_id = %s",
    _binding_select("kinds", "FROM kinds", "kinds.id = %s"),
)


def upgrade_search_schema(connection: Connection) -> None:
    for table in SEARCH_TABLES:
        table.create(connection, checkfirst=True)
    if connection.dialect.name == "mysql":
        lower = 0
        while ids := connection.exec_driver_sql(SEARCH_BATCH, (lower,)).scalars().all():
            upper = ids[-1]
            for statement in MYSQL_BACKFILL:
                connection.exec_driver_sql(statement, (lower, upper))
            lower = upper
    else:
        fields = (
            Kind.id,
            Kind.kind,
            Kind.name,
            Kind.user_id,
            Kind.namespace,
            Kind.json,
        )
        rows = connection.execute(
            select(*fields).where(
                Kind.kind.in_(("Skill", "SkillBinding")), Kind.is_active.is_(True)
            )
        )
        for row in rows:
            refresh_sqlite(connection, *row)


def downgrade_search_schema(connection: Connection) -> None:
    for table in reversed(SEARCH_TABLES):
        table.drop(connection, checkfirst=True)
