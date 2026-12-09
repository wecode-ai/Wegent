"""Index subtasks by task ID for task-scoped reads and updates."""

from alembic import op

revision = "e8f4b971d620"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index("ix_subtasks_task_id", "subtasks", ["task_id"])


def downgrade() -> None:
    op.drop_index("ix_subtasks_task_id", table_name="subtasks")
