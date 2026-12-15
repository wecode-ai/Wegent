"""Index project-scoped chat pagination."""

import sqlalchemy as sa
from alembic import context, op

revision = "2ec9f147a5d8"
down_revision = "52c41f8e9a6d"
branch_labels = None
depends_on = None


def _has_index() -> bool:
    return any(
        index["name"] == "idx_project_chat_scope_order"
        for index in sa.inspect(op.get_bind()).get_indexes("project_chat_messages")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _has_index():
        op.execute(
            "ALTER TABLE project_chat_messages ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_project_chat_scope_order "
            "(project_id, task_id, id)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _has_index():
        op.execute(
            "ALTER TABLE project_chat_messages ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_project_chat_scope_order"
        )
