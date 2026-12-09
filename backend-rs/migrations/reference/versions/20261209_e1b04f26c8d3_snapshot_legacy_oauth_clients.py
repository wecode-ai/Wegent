"""Snapshot stored dynamic OAuth clients without changing user grants."""

from alembic import op

revision = "e1b04f26c8d3"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """INSERT INTO kinds (user_id, kind, namespace, name, json, is_active, created_at, updated_at)
        SELECT 0, 'ConnectorOAuthRegistration', 'system', CONCAT('legacy-dcr-', app.id, '-', SHA2(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')), 256)), JSON_OBJECT('spec', JSON_OBJECT('appId', app.id, 'epoch', COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')), ''), 'clientEncrypted', JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')))), 1, NOW(), NOW()
        FROM kinds AS app
        WHERE app.kind = 'ConnectorApp'
            AND app.namespace = 'system'
            AND app.user_id = 0
            AND app.is_active = 1
            AND app.name <> 'github'
            AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.authType')) = 'oauth2'
            AND JSON_TYPE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')) = 'STRING'
            AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')) <> ''
            AND JSON_EXTRACT(app.json, '$.spec.legacyDcrRegistrationId') IS NULL
            AND NOT EXISTS (SELECT 1 FROM kinds AS reg
        WHERE reg.kind = 'ConnectorOAuthRegistration'
            AND reg.namespace = 'system'
            AND reg.user_id = 0
            AND reg.name = CONCAT('legacy-dcr-', app.id, '-', SHA2(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')), 256)))
        """
    )
    op.execute(
        """UPDATE kinds AS app JOIN kinds AS reg ON reg.kind = 'ConnectorOAuthRegistration'
            AND reg.namespace = 'system'
            AND reg.user_id = 0
            AND reg.is_active = 1
            AND reg.name = CONCAT('legacy-dcr-', app.id, '-', SHA2(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEncrypted')), 256))
            AND JSON_UNQUOTE(JSON_EXTRACT(reg.json, '$.spec.epoch')) = COALESCE(JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')), '')
        SET app.json = JSON_SET(app.json, '$.spec.legacyDcrRegistrationId', reg.id, '$.spec.oauthClientRegistered', TRUE)
        WHERE app.kind = 'ConnectorApp'
            AND app.namespace = 'system'
            AND app.user_id = 0
            AND app.is_active = 1
            AND app.name <> 'github'
            AND JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.authType')) = 'oauth2'
            AND JSON_EXTRACT(app.json, '$.spec.legacyDcrRegistrationId') IS NULL
        """
    )


def downgrade() -> None:
    # Refreshed grants may already reference these IDs. Older code ignores them.
    pass
