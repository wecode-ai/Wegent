"""Index the latest Issue execution for each runtime device alias."""

import sqlalchemy as sa
from alembic import op

revision = "e58a37b2904c"
down_revision = "d72be4c081af"
branch_labels = None
depends_on = None

TABLE_NAME = "loop_item_executions"
INDEX_NAME = "idx_exec_runtime_continuation"
INDEX_COLUMNS = [
    "runtime_task_id",
    "executor_owner_user_id",
    "loop_item_id",
    "cloud_project_id",
    "runtime_device_id",
]


def _online_mysql() -> bool:
    context = op.get_context()
    return not context.as_sql and context.dialect.name == "mysql"


def _index_exists() -> bool:
    # MySQL can commit DDL before the revision stamp. The native migration's
    # HAVING clause likewise returns no row on conflict so fetch_one fails.
    query = sa.text(
        """
        SELECT s.INDEX_NAME, s.SEQ_IN_INDEX, s.COLUMN_NAME,
               s.NON_UNIQUE=1 AND s.INDEX_TYPE='BTREE' AND s.IS_VISIBLE='YES'
               AND s.COLLATION='A' AND s.SUB_PART IS NULL AND s.EXPRESSION IS NULL
               AND OCTET_LENGTH(s.INDEX_COMMENT)=0 AND OCTET_LENGTH(s.COMMENT)=0
               AS expected_options
        FROM information_schema.TABLES t
        LEFT JOIN information_schema.STATISTICS s
          ON s.TABLE_SCHEMA=t.TABLE_SCHEMA AND s.TABLE_NAME=t.TABLE_NAME
          AND s.INDEX_NAME=:index_name
        WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME=:table_name
          AND t.TABLE_TYPE='BASE TABLE'
        ORDER BY s.SEQ_IN_INDEX
        """
    )
    params = {"table_name": TABLE_NAME, "index_name": INDEX_NAME}
    rows = op.get_bind().execute(query, params).all()
    if not rows:
        raise RuntimeError(f"Missing table {TABLE_NAME}")
    if rows[0].INDEX_NAME is None:
        return False
    expected = [
        (INDEX_NAME, position, column, 1)
        for position, column in enumerate(INDEX_COLUMNS, start=1)
    ]
    if rows != expected:
        raise RuntimeError(f"Conflicting definition for {TABLE_NAME}.{INDEX_NAME}")
    return True


def upgrade() -> None:
    if _online_mysql() and _index_exists():
        return
    op.create_index(INDEX_NAME, TABLE_NAME, INDEX_COLUMNS)


def downgrade() -> None:
    if _online_mysql() and not _index_exists():
        return
    op.drop_index(INDEX_NAME, table_name=TABLE_NAME)
