"""Index the event type of Issue comments for assignment-history reads."""

import sqlalchemy as sa
from alembic import context, op

revision = "52c41f8e9a6d"
down_revision = "6ae46f98ad17"
branch_labels = None
depends_on = None

_COLUMN = "comment_event_type"
_INDEX = "idx_loop_items_comment_event"
_EVENT = "JSON_EXTRACT(metadata, '$.event_type')"
_EXPRESSION = (
    "CASE WHEN resource_type = 'comment' THEN "
    f"SUBSTR(CASE {_EVENT} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({_EVENT}) END, 1, 64) "
    "END"
)


def _exists() -> bool:
    return any(
        column["name"] == _COLUMN
        for column in sa.inspect(op.get_bind()).get_columns("loop_items")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _exists():
        # MySQL 5.7 needs a table copy for a stored generated column.
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=COPY, LOCK=SHARED, "
            f"ADD COLUMN {_COLUMN} VARCHAR(64) GENERATED ALWAYS AS ({_EXPRESSION}) STORED, "
            f"ADD INDEX {_INDEX} ({_COLUMN}, resource_type, loop_item_id)"
        )
    # Refresh prefix cardinalities after the table copy, including on retry.
    op.execute("ANALYZE TABLE loop_items")


def downgrade() -> None:
    if context.is_offline_mode() or _exists():
        op.execute(
            "ALTER TABLE loop_items ALGORITHM=INPLACE, LOCK=NONE, "
            f"DROP INDEX {_INDEX}, DROP COLUMN {_COLUMN}"
        )
