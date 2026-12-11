"""Index recipient-owned Runtime task bindings."""

import sqlalchemy as sa
from alembic import context, op

revision = "91c63e4bf850"
down_revision = "8f4c72ba19de"
branch_labels = None
depends_on = None


def _has_index() -> bool:
    return any(
        index["name"] == "idx_loop_items_owner_task_binding"
        for index in sa.inspect(op.get_bind()).get_indexes("loop_items")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _has_index():
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_loop_items_owner_task_binding "
            "(task_user_id, task_id, resource_type, loop_item_id)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _has_index():
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_loop_items_owner_task_binding"
        )
