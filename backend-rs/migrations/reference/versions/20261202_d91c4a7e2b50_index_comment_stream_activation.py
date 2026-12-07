"""Index activation boundaries for commit-ordered Issue comment streams."""

from alembic import op

revision = "d91c4a7e2b50"
down_revision = "c83a91d6e427"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index(
        "idx_loop_items_parent_type_created",
        "loop_items",
        ["parent_id", "resource_type", "created_at", "sort_order"],
    )
    op.create_index(
        "idx_loop_items_user_type_item",
        "loop_items",
        ["user_id", "resource_type", "loop_item_id"],
    )


def downgrade():
    op.drop_index("idx_loop_items_user_type_item", table_name="loop_items")
    op.drop_index("idx_loop_items_parent_type_created", table_name="loop_items")
