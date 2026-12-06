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


def _exists(column: bool = False) -> bool:
    inspector = sa.inspect(op.get_bind())
    if column:
        entries = inspector.get_columns("wework_notifications")
        name = "inbox_is_collaboration"
    else:
        entries = inspector.get_indexes("wework_notifications")
        name = "idx_wework_notifications_category_page"
    return any(entry["name"] == name for entry in entries)


def upgrade() -> None:
    if context.is_offline_mode() or not _exists(column=True):
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD COLUMN inbox_is_collaboration BOOL GENERATED ALWAYS AS ("
            "kind IN ('assignment', 'mention', 'execution', "
            "'issue_dispatch_assignment', 'issue_shared')) VIRTUAL NOT NULL "
            "COMMENT 'Category used by the Wework inbox'"
        )
    if context.is_offline_mode() or not _exists():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_wework_notifications_category_page "
            "(user_id, inbox_is_collaboration, created_at, id), "
            "ADD INDEX idx_wework_notifications_unread "
            "(user_id, is_read, inbox_is_collaboration)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _exists():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_wework_notifications_category_page, "
            "DROP INDEX idx_wework_notifications_unread"
        )
    if context.is_offline_mode() or _exists(column=True):
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP COLUMN inbox_is_collaboration"
        )
