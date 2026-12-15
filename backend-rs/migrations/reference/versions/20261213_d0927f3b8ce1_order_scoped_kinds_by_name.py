"""Index scoped Kind lists in name order without changing ID pagination."""

import sqlalchemy as sa
from alembic import context, op

revision = "d0927f3b8ce1"
down_revision = "e478f1c692ab"
branch_labels = None
depends_on = None


def _has_index() -> bool:
    return any(
        index["name"] == "ix_kinds_user_kind_ns_active_name"
        for index in sa.inspect(op.get_bind()).get_indexes("kinds")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _has_index():
        op.execute(
            "ALTER TABLE kinds ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX ix_kinds_user_kind_ns_active_name "
            "(user_id, kind, namespace, is_active, name)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _has_index():
        op.execute(
            "ALTER TABLE kinds ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX ix_kinds_user_kind_ns_active_name"
        )
