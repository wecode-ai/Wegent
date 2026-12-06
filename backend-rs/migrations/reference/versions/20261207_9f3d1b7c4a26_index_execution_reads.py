"""Index Issue assignment history, execution queues, and lease recovery.

Revision ID: 9f3d1b7c4a26
Revises: d91c4a7e2b50
"""

import sqlalchemy as sa

from alembic import context, op

revision = "9f3d1b7c4a26"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def _has_index(table_name: str, index_name: str) -> bool:
    return any(
        index["name"] == index_name
        for index in sa.inspect(op.get_bind()).get_indexes(table_name)
    )


def _has_assignment_column() -> bool:
    return any(
        column["name"] == "assignment_event"
        for column in sa.inspect(op.get_bind()).get_columns("loop_items")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _has_index(
        "loop_item_executions", "idx_exec_item_latest"
    ):
        op.execute(
            "ALTER TABLE loop_item_executions ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_exec_item_latest (loop_item_id, id), "
            "ADD INDEX idx_exec_project_status (cloud_project_id, status), "
            "ADD INDEX idx_exec_status_lease (status, lease_expires_at)"
        )
    # MySQL can add a virtual column and its index online in separate statements.
    if context.is_offline_mode() or not _has_assignment_column():
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD COLUMN assignment_event TINYINT GENERATED ALWAYS AS ("
            "CASE WHEN resource_type = 'comment' AND "
            "JSON_EXTRACT(metadata, '$.event_type') = 'assignment' "
            "THEN 1 ELSE 0 END) VIRTUAL"
        )
    if context.is_offline_mode() or not _has_index(
        "loop_items", "idx_loop_items_assignment_history"
    ):
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_loop_items_assignment_history "
            "(loop_item_id, resource_type, assignment_event)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _has_index(
        "loop_items", "idx_loop_items_assignment_history"
    ):
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_loop_items_assignment_history"
        )
    if context.is_offline_mode() or _has_assignment_column():
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP COLUMN assignment_event"
        )
    if context.is_offline_mode() or _has_index(
        "loop_item_executions", "idx_exec_item_latest"
    ):
        op.execute(
            "ALTER TABLE loop_item_executions "
            "DROP INDEX idx_exec_item_latest, DROP INDEX idx_exec_project_status, "
            "DROP INDEX idx_exec_status_lease"
        )
