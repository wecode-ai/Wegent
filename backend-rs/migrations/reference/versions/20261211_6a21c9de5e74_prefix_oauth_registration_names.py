"""Index connector OAuth registration ownership using the existing name index."""

from alembic import op

revision = "6a21c9de5e74"
down_revision = "e2f6c951a40b"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_bind().dialect.name == "sqlite":
        op.execute(
            """
        UPDATE kinds SET name = 'dcr:' || json_extract(json, '$.spec.appId') || ':' || name
        WHERE kind = 'ConnectorOAuthRegistration'
          AND namespace = 'system'
          AND user_id = 0
          AND json_type(json, '$.spec.appId') = 'integer'
          AND json_extract(json, '$.spec.appId') > 0
          AND length(name) = 64
          AND name NOT GLOB '*[^0-9a-f]*'
        """
        )
    else:
        op.execute(
            """
        UPDATE kinds SET name = CONCAT(CONCAT('dcr:', JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.appId')), ':'), name)
        WHERE kind = 'ConnectorOAuthRegistration'
          AND namespace = 'system'
          AND user_id = 0
          AND JSON_TYPE(JSON_EXTRACT(json, '$.spec.appId')) = 'INTEGER'
          AND CAST(JSON_EXTRACT(json, '$.spec.appId') AS SIGNED) > 0
          AND name REGEXP '^[0-9a-f]{64}$'
        """
        )


def downgrade() -> None:
    if op.get_bind().dialect.name == "sqlite":
        op.execute(
            """
        UPDATE kinds SET name = substr(name, -64)
        WHERE kind = 'ConnectorOAuthRegistration'
          AND namespace = 'system'
          AND user_id = 0
          AND json_type(json, '$.spec.appId') = 'integer'
          AND json_extract(json, '$.spec.appId') > 0
          AND name = ('dcr:' || json_extract(json, '$.spec.appId') || ':' || substr(name, -64))
          AND length(substr(name, -64)) = 64
          AND substr(name, -64) NOT GLOB '*[^0-9a-f]*'
        """
        )
    else:
        op.execute(
            """
        UPDATE kinds SET name = RIGHT(name, 64)
        WHERE kind = 'ConnectorOAuthRegistration'
          AND namespace = 'system'
          AND user_id = 0
          AND JSON_TYPE(JSON_EXTRACT(json, '$.spec.appId')) = 'INTEGER'
          AND CAST(JSON_EXTRACT(json, '$.spec.appId') AS SIGNED) > 0
          AND name = CONCAT(CONCAT('dcr:', JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.appId')), ':'), RIGHT(name, 64))
          AND RIGHT(name, 64) REGEXP '^[0-9a-f]{64}$'
        """
        )
