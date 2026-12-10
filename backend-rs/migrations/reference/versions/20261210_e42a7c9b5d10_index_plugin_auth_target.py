"""Index account-scoped plugin authentication target discovery."""

from alembic import op

revision = "e42a7c9b5d10"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE kinds ADD COLUMN plugin_auth_target_hash BINARY(32) "
        "GENERATED ALWAYS AS (CASE WHEN kind=_utf8mb4'ConnectorConnection' "
        "AND namespace=_utf8mb4'plugin-auth' THEN CAST(UNHEX(SHA2(CAST(JSON_ARRAY("
        "JSON_EXTRACT(json,_utf8mb4'$.spec.sourceIdentity'),"
        "JSON_EXTRACT(json,_utf8mb4'$.spec.connectorSlug')) "
        "AS CHAR CHARACTER SET utf8mb4),256)) AS BINARY(32)) ELSE NULL END) VIRTUAL, "
        "ADD INDEX idx_plugin_auth_target "
        "(user_id,plugin_auth_target_hash,is_active)"
    )


def downgrade() -> None:
    op.execute(
        "ALTER TABLE kinds DROP INDEX idx_plugin_auth_target, "
        "DROP COLUMN plugin_auth_target_hash"
    )
