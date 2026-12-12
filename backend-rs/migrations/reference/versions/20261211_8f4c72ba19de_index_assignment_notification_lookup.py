"""Index assignment notification lookups for existing inbox rows.

Revision ID: 8f4c72ba19de
Revises: 2ec9f147a5d8
"""

import sqlalchemy as sa
from alembic import context, op

revision = "8f4c72ba19de"
down_revision = "2ec9f147a5d8"
branch_labels = None
depends_on = None


def _has_column() -> bool:
    return any(
        column["name"] == "human_assignment_key"
        for column in sa.inspect(op.get_bind()).get_columns("wework_notifications")
    )


def _has_index() -> bool:
    return any(
        index["name"] == "idx_wework_notifications_assignment"
        for index in sa.inspect(op.get_bind()).get_indexes("wework_notifications")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _has_column():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD COLUMN human_assignment_key VARCHAR(72) GENERATED ALWAYS AS "
            "(CASE WHEN kind = 'issue_dispatch_assignment' THEN "
            "SUBSTR(HEX(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.humanAssignmentId'))), "
            "1, 72) END) VIRTUAL "
            "COMMENT 'Hex prefix of the human assignment ID for notification lookup'"
        )
    if context.is_offline_mode() or not _has_index():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_wework_notifications_assignment "
            "(user_id, kind, human_assignment_key)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _has_index():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_wework_notifications_assignment"
        )
    if context.is_offline_mode() or _has_column():
        op.execute(
            "ALTER TABLE wework_notifications ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP COLUMN human_assignment_key"
        )
