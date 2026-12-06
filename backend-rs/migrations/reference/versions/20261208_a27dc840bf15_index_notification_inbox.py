"""Index the categorized Wework inbox and unread counts.

Revision ID: a27dc840bf15
Revises: 9f3d1b7c4a26
"""

import sqlalchemy as sa

from alembic import context, op

revision = "a27dc840bf15"
down_revision = "9f3d1b7c4a26"
branch_labels = None
depends_on = None


def _exists() -> bool:
    return any(
        index["name"] == "idx_wework_notifications_kind_page"
        for index in sa.inspect(op.get_bind()).get_indexes("wework_notifications")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _exists():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_wework_notifications_kind_page "
            "(user_id, kind, created_at, id), "
            "ADD INDEX idx_wework_notifications_unread "
            "(user_id, is_read, kind)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _exists():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_wework_notifications_kind_page, "
            "DROP INDEX idx_wework_notifications_unread"
        )
