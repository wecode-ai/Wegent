"""Index the approved project-parent relationship scope."""

import sqlalchemy as sa
from alembic import context, op

revision = "6ae46f98ad17"
down_revision = "a27dc840bf15"
branch_labels = None
depends_on = None


def _has_index() -> bool:
    return any(
        index["name"] == "idx_resource_members_parent_scope"
        for index in sa.inspect(op.get_bind()).get_indexes("resource_members")
    )


def upgrade() -> None:
    if context.is_offline_mode() or not _has_index():
        op.execute(
            "ALTER TABLE resource_members ALGORITHM=INPLACE, LOCK=NONE, "
            "ADD INDEX idx_resource_members_parent_scope "
            "(resource_type, entity_type, status, resource_id)"
        )


def downgrade() -> None:
    if context.is_offline_mode() or _has_index():
        op.execute(
            "ALTER TABLE resource_members ALGORITHM=INPLACE, LOCK=NONE, "
            "DROP INDEX idx_resource_members_parent_scope"
        )
