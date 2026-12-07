"""Index account resource-name history, including inactive installations."""

from alembic import op

revision = "e4b7c2d9f610"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "idx_kinds_user_kind_ns_name",
        "kinds",
        ["user_id", "kind", "namespace", "name"],
    )


def downgrade() -> None:
    op.drop_index("idx_kinds_user_kind_ns_name", table_name="kinds")
