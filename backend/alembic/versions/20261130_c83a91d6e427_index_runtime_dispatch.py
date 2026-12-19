"""Index scheduled runtime dispatch retries.

Revision ID: c83a91d6e427
Revises: b1c2d3e4f5a6
"""

from alembic import op

revision = "c83a91d6e427"
down_revision = "b1c2d3e4f5a6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE loop_item_executions "
        "ADD COLUMN dispatch_device_id BIGINT NOT NULL DEFAULT 0, "
        "ADD COLUMN next_dispatch_at DATETIME(6) NOT NULL "
        "DEFAULT '1970-01-01 00:00:00', "
        "ADD INDEX idx_exec_dispatch_due "
        "(status, execution_environment, next_dispatch_at, id)"
    )


def downgrade() -> None:
    op.execute(
        "ALTER TABLE loop_item_executions DROP INDEX idx_exec_dispatch_due, "
        "DROP COLUMN next_dispatch_at, DROP COLUMN dispatch_device_id"
    )
