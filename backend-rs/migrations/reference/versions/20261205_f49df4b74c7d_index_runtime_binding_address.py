"""Index Runtime binding admission by its owner and task address.

Revision ID: f49df4b74c7d
Revises: d91c4a7e2b50
"""

from alembic import op

revision = "f49df4b74c7d"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "idx_loop_items_execution_address",
        "loop_items",
        ["task_user_id", "task_id", "device_id"],
    )


def downgrade() -> None:
    op.drop_index("idx_loop_items_execution_address", table_name="loop_items")
