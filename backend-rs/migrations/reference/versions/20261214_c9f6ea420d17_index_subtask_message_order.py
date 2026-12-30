"""Index message ordering for task continuations."""

import sqlalchemy as sa
from alembic import op

revision = "c9f6ea420d17"
down_revision = "b8ea6039f14c"
branch_labels = None
depends_on = None

INDEX_NAME = "idx_task_id_message_id"
INDEX_COLUMNS = ["task_id", "message_id"]


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "mysql":
        exists = bind.execute(
            sa.text(
                "SELECT COUNT(*) AS n FROM (SELECT INDEX_NAME FROM information_schema.STATISTICS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='subtasks' AND SEQ_IN_INDEX IN (1,2) "
                "AND SUB_PART IS NULL AND IS_VISIBLE='YES' AND INDEX_TYPE='BTREE' "
                "GROUP BY INDEX_NAME HAVING SUM(SEQ_IN_INDEX=1 AND COLUMN_NAME='task_id')=1 "
                "AND SUM(SEQ_IN_INDEX=2 AND COLUMN_NAME='message_id')=1) AS equivalent_indexes"
            )
        ).scalar_one()
    else:
        exists = any(
            idx["column_names"][:2] == INDEX_COLUMNS
            for idx in sa.inspect(bind).get_indexes("subtasks")
        )
    if not exists:
        op.create_index(INDEX_NAME, "subtasks", INDEX_COLUMNS)


def downgrade() -> None:
    # Keep indexes that may have been provisioned before this revision.
    pass
