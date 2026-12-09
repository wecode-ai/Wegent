"""Index legacy subtask runtime lookups without duplicating existing indexes."""

import sqlalchemy as sa
from alembic import op

revision = "f21c8d307a62"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None

INDEX_NAME = "ix_subtasks_task_cleanup_task_id"


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "mysql":
        exists = bind.execute(
            sa.text(
                "SELECT COUNT(*) FROM information_schema.STATISTICS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='subtasks' "
                "AND COLUMN_NAME='task_id' AND SEQ_IN_INDEX=1 AND SUB_PART IS NULL "
                "AND IS_VISIBLE='YES' AND INDEX_TYPE='BTREE'"
            )
        ).scalar_one()
    else:
        exists = any(
            idx["column_names"][:1] == ["task_id"]
            for idx in sa.inspect(bind).get_indexes("subtasks")
        )
    if not exists:
        op.create_index(INDEX_NAME, "subtasks", ["task_id"])


def downgrade() -> None:
    if any(
        idx["name"] == INDEX_NAME
        for idx in sa.inspect(op.get_bind()).get_indexes("subtasks")
    ):
        op.drop_index(INDEX_NAME, table_name="subtasks")
