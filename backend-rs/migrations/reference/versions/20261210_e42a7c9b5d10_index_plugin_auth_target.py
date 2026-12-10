"""Index account-scoped plugin authentication target discovery."""

from alembic import op

revision = "e42a7c9b5d10"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "CREATE INDEX idx_plugin_auth_target ON kinds (user_id,(CASE "
        "WHEN kind=_utf8mb4'ConnectorConnection' AND namespace=_utf8mb4'plugin-auth' "
        "THEN CAST(UNHEX(SHA2(CAST(JSON_ARRAY("
        "JSON_EXTRACT(json,_utf8mb4'$.spec.sourceIdentity'),"
        "JSON_EXTRACT(json,_utf8mb4'$.spec.connectorSlug')) AS CHAR CHARACTER SET utf8mb4),256)) "
        "AS BINARY(32)) ELSE NULL END),is_active)"
    )


def downgrade() -> None:
    op.drop_index("idx_plugin_auth_target", table_name="kinds")
