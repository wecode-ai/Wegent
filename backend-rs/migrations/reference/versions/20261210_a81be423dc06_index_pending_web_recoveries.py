"""Index pending web index recoveries.

Revision ID: a81be423dc06
Revises: d91c4a7e2b50
"""

from alembic import context, op
from sqlalchemy import inspect

revision = "a81be423dc06"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None
TABLE = "knowledge_documents"
COLUMN = "web_index_recovery_ready"
INDEX = "ix_knowledge_documents_web_recovery"


def upgrade() -> None:
    inspector = None if context.is_offline_mode() else inspect(op.get_bind())
    mysql = op.get_context().dialect.name == "mysql"
    if inspector is None or not any(
        col["name"] == COLUMN for col in inspector.get_columns(TABLE)
    ):
        add_column = (
            f"ALTER TABLE {TABLE} ADD COLUMN {COLUMN} BOOL GENERATED ALWAYS AS "
            "(CASE WHEN source_type = 'web' AND status = 'enabled' "
            "AND index_status = 'failed' AND JSON_EXTRACT(source_config, "
            "'$._web_index_recovery_attachment_id') = attachment_id THEN 1 ELSE 0 END) VIRTUAL"
        )
        op.execute(add_column + (", ALGORITHM=INPLACE, LOCK=NONE" if mysql else ""))
    if inspector is None or not inspector.has_index(TABLE, INDEX):
        create_index = f"CREATE INDEX {INDEX} ON {TABLE} ({COLUMN}, updated_at, id)"
        op.execute(create_index + (" ALGORITHM=INPLACE LOCK=NONE" if mysql else ""))


def downgrade() -> None:
    inspector = None if context.is_offline_mode() else inspect(op.get_bind())
    if inspector is None or inspector.has_index(TABLE, INDEX):
        op.drop_index(INDEX, table_name=TABLE)
    if inspector is None or any(
        col["name"] == COLUMN for col in inspector.get_columns(TABLE)
    ):
        op.drop_column(TABLE, COLUMN)
