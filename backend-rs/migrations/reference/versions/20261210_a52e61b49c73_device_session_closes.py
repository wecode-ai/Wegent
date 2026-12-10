"""Persist deferred device closes and index continuation lookups."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql
from sqlalchemy.engine.reflection import Inspector

revision = "a52e61b49c73"
down_revision = "f21c8d307a62"
branch_labels = None
depends_on = None

MESSAGE_INDEX = "idx_subtasks_task_message"
EXECUTOR_INDEX = "idx_subtasks_assistant_executor"
EXECUTOR_FLAG = "has_assistant_executor"
EXECUTOR_FLAG_SQL = (
    "CASE WHEN `role` = 'ASSISTANT' AND executor_name <> '' THEN 1 ELSE 0 END"
)


def _target_tables(inspector: Inspector) -> list[str]:
    return ["subtasks"]


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("device_session_closes"):
        op.create_table(
            "device_session_closes",
            sa.Column("user_id", sa.Integer, primary_key=True),
            sa.Column(
                "device_id",
                sa.String(255).with_variant(
                    mysql.VARCHAR(255, collation="utf8mb4_bin"), "mysql"
                ),
                primary_key=True,
            ),
            sa.Column("task_id", sa.BigInteger, primary_key=True),
            sa.Column(
                "retry_at",
                sa.DateTime().with_variant(mysql.DATETIME(fsp=6), "mysql"),
                nullable=False,
            ),
            mysql_engine="InnoDB",
            mysql_charset="utf8mb4",
        )
    if not any(
        index["name"] == "idx_device_session_close_due"
        for index in inspector.get_indexes("device_session_closes")
    ):
        op.create_index(
            "idx_device_session_close_due", "device_session_closes", ["retry_at"]
        )

    for table in _target_tables(inspector):
        indices = inspector.get_indexes(table)
        if not any(
            index["column_names"][:2] == ["task_id", "message_id"] for index in indices
        ):
            op.create_index(MESSAGE_INDEX, table, ["task_id", "message_id"])
        if EXECUTOR_FLAG not in {
            column["name"] for column in inspector.get_columns(table)
        }:
            op.add_column(
                table,
                sa.Column(
                    EXECUTOR_FLAG,
                    sa.Boolean(),
                    sa.Computed(EXECUTOR_FLAG_SQL, persisted=False),
                ),
            )
        if not any(index["name"] == EXECUTOR_INDEX for index in indices):
            op.create_index(EXECUTOR_INDEX, table, ["task_id", EXECUTOR_FLAG, "id"])


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    for table in _target_tables(inspector):
        for index in inspector.get_indexes(table):
            if index["name"] in (EXECUTOR_INDEX, MESSAGE_INDEX):
                op.drop_index(index["name"], table_name=table)
        if EXECUTOR_FLAG in {column["name"] for column in inspector.get_columns(table)}:
            op.drop_column(table, EXECUTOR_FLAG)
    op.drop_table("device_session_closes")
