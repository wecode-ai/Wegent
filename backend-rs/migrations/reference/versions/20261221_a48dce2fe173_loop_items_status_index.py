"""Normalize the loop_items status index."""

import sqlalchemy as sa
from alembic import op

revision = "a48dce2fe173"
down_revision = "e58a37b2904c"
branch_labels = None
depends_on = None

INDEX = "idx_loop_items_status"
LEGACY = "ix_loop_items_status"


def _mysql_change(first: tuple[str, str], second: tuple[str, str]) -> None:
    # Resolve the action at execution time, including in offline SQL scripts.
    # Only fixed migration strings can become DDL, never database metadata.
    def action(condition: str, change: str) -> str:
        ddl = f"ALTER TABLE loop_items {change}, ALGORITHM=INPLACE, LOCK=NONE"
        escaped = ddl.replace("'", "''")
        return f"WHEN {condition} THEN '{escaped}'"

    query = f"""
        SELECT CASE {action(*first)} {action(*second)} ELSE 'DO 0' END
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='loop_items'
          AND INDEX_NAME IN ('ix_loop_items_status','idx_loop_items_status')
        HAVING COUNT(*)=0 OR (
            COUNT(*)=1 AND SUM(COLUMN_NAME='status' AND NON_UNIQUE=1
                AND INDEX_TYPE='BTREE' AND IS_VISIBLE='YES' AND COLLATION='A'
                AND SUB_PART IS NULL AND EXPRESSION IS NULL
                AND (INDEX_NAME='idx_loop_items_status' OR OCTET_LENGTH(INDEX_COMMENT)=0))=1
        )
    """
    if op.get_context().as_sql:
        # A conflicting definition yields NULL, so PREPARE fails before stamping.
        op.execute(f"SET @loop_status_ddl = ({query})")
        op.execute("PREPARE loop_status_stmt FROM @loop_status_ddl")
        op.execute("EXECUTE loop_status_stmt")
        op.execute("DEALLOCATE PREPARE loop_status_stmt")
        return
    ddl = op.get_bind().execute(sa.text(query)).scalar_one_or_none()
    if ddl is None:
        raise RuntimeError("Conflicting loop_items status indexes")
    if ddl != "DO 0":
        op.execute(ddl)


def upgrade() -> None:
    if op.get_context().dialect.name != "mysql":
        op.create_index(INDEX, "loop_items", ["status"])
        return
    # MySQL may commit DDL before the revision stamp. Preserve rollback ownership.
    add = f"ADD INDEX {INDEX} (status)"
    _mysql_change(
        ("COUNT(*)=0", f"{add} COMMENT '{revision}:added'"),
        (
            f"MAX(INDEX_NAME)='{LEGACY}'",
            f"DROP INDEX {LEGACY}, {add} COMMENT '{revision}:replaced'",
        ),
    )


def downgrade() -> None:
    if op.get_context().dialect.name != "mysql":
        op.drop_index(INDEX, table_name="loop_items")
        return
    owned = f"MAX(INDEX_NAME)='{INDEX}' AND CAST(MAX(INDEX_COMMENT) AS BINARY)"
    drop = f"DROP INDEX {INDEX}"
    _mysql_change(
        (f"{owned}='{revision}:added'", drop),
        (f"{owned}='{revision}:replaced'", f"{drop}, ADD INDEX {LEGACY} (status)"),
    )
