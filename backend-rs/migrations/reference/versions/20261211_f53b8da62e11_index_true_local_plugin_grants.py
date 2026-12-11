"""Index strictly authorized local plugin accounts without rewriting Kind JSON."""

from alembic import op

revision = "f53b8da62e11"
down_revision = "e42a7c9b5d10"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("DROP TRIGGER IF EXISTS trg_plugin_auth_grant_preflight")
    op.execute(
        "CREATE TRIGGER trg_plugin_auth_grant_preflight AFTER INSERT ON kinds FOR EACH ROW BEGIN END"
    )
    op.execute("DROP TRIGGER trg_plugin_auth_grant_preflight")
    op.execute(
        "ALTER TABLE kinds DROP INDEX idx_plugin_auth_target, ADD COLUMN plugin_auth_disconnected BOOL GENERATED ALWAYS AS (CASE WHEN kind=_utf8mb4'ConnectorConnection' AND namespace=_utf8mb4'plugin-auth' AND JSON_UNQUOTE(JSON_EXTRACT(json,_utf8mb4'$.spec.status'))=_utf8mb4'disconnected' THEN 1 ELSE 0 END) VIRTUAL, ADD INDEX idx_plugin_auth_target (user_id,plugin_auth_target_hash,is_active,plugin_auth_disconnected)"
    )
    op.execute(
        "CREATE TABLE plugin_auth_local_grant_index (\n\tconnection_kind_id INTEGER NOT NULL, \n\tprincipal_hash BINARY(32) NOT NULL, \n\tuser_id INTEGER NOT NULL, \n\ttarget_hash BINARY(32) NOT NULL, \n\tPRIMARY KEY (connection_kind_id, principal_hash)\n)ENGINE=InnoDB CHARSET=utf8mb4 COLLATE utf8mb4_unicode_ci"
    )
    op.execute(
        "CREATE INDEX idx_plugin_auth_local_grant ON plugin_auth_local_grant_index (user_id, target_hash, principal_hash, connection_kind_id)"
    )
    op.execute(
        "CREATE TRIGGER trg_plugin_auth_grant_insert AFTER INSERT ON kinds FOR EACH ROW BEGIN IF NEW.kind='ConnectorConnection' AND NEW.namespace='plugin-auth' AND NEW.is_active=1 AND JSON_UNQUOTE(JSON_EXTRACT(NEW.json,'$.spec.status'))='connected' THEN INSERT INTO plugin_auth_local_grant_index(connection_kind_id,principal_hash,user_id,target_hash) SELECT NEW.id,UNHEX(SHA2(CAST(grantee.principal AS CHAR CHARACTER SET utf8mb4),256)),NEW.user_id,CAST(UNHEX(SHA2(CAST(JSON_ARRAY(JSON_EXTRACT(NEW.json,_utf8mb4'$.spec.sourceIdentity'),JSON_EXTRACT(NEW.json,_utf8mb4'$.spec.connectorSlug')) AS CHAR CHARACTER SET utf8mb4),256)) AS BINARY(32)) FROM JSON_TABLE(COALESCE(JSON_KEYS(JSON_EXTRACT(NEW.json,_utf8mb4'$.spec.localGrants')),JSON_ARRAY()),'$[*]' COLUMNS(principal LONGTEXT PATH '$')) AS grantee WHERE JSON_TYPE(JSON_EXTRACT(NEW.json,CONCAT(_utf8mb4'$.spec.localGrants.',JSON_QUOTE(grantee.principal))))=_utf8mb4'BOOLEAN' AND JSON_EXTRACT(NEW.json,CONCAT(_utf8mb4'$.spec.localGrants.',JSON_QUOTE(grantee.principal)))=CAST(_utf8mb4'true' AS JSON); END IF; END"
    )
    op.execute(
        "CREATE TRIGGER trg_plugin_auth_grant_update AFTER UPDATE ON kinds FOR EACH ROW BEGIN IF ((OLD.kind='ConnectorConnection' AND OLD.namespace='plugin-auth') OR (NEW.kind='ConnectorConnection' AND NEW.namespace='plugin-auth')) AND NOT ((OLD.id<=>NEW.id) AND (OLD.user_id<=>NEW.user_id) AND (OLD.kind<=>NEW.kind) AND (OLD.namespace<=>NEW.namespace) AND (OLD.is_active<=>NEW.is_active) AND (JSON_EXTRACT(OLD.json,'$.spec.sourceIdentity','$.spec.connectorSlug','$.spec.status','$.spec.localGrants')<=>JSON_EXTRACT(NEW.json,'$.spec.sourceIdentity','$.spec.connectorSlug','$.spec.status','$.spec.localGrants'))) THEN DELETE FROM plugin_auth_local_grant_index WHERE connection_kind_id=OLD.id; IF NEW.kind='ConnectorConnection' AND NEW.namespace='plugin-auth' AND NEW.is_active=1 AND JSON_UNQUOTE(JSON_EXTRACT(NEW.json,'$.spec.status'))='connected' THEN INSERT INTO plugin_auth_local_grant_index(connection_kind_id,principal_hash,user_id,target_hash) SELECT NEW.id,UNHEX(SHA2(CAST(grantee.principal AS CHAR CHARACTER SET utf8mb4),256)),NEW.user_id,CAST(UNHEX(SHA2(CAST(JSON_ARRAY(JSON_EXTRACT(NEW.json,_utf8mb4'$.spec.sourceIdentity'),JSON_EXTRACT(NEW.json,_utf8mb4'$.spec.connectorSlug')) AS CHAR CHARACTER SET utf8mb4),256)) AS BINARY(32)) FROM JSON_TABLE(COALESCE(JSON_KEYS(JSON_EXTRACT(NEW.json,_utf8mb4'$.spec.localGrants')),JSON_ARRAY()),'$[*]' COLUMNS(principal LONGTEXT PATH '$')) AS grantee WHERE JSON_TYPE(JSON_EXTRACT(NEW.json,CONCAT(_utf8mb4'$.spec.localGrants.',JSON_QUOTE(grantee.principal))))=_utf8mb4'BOOLEAN' AND JSON_EXTRACT(NEW.json,CONCAT(_utf8mb4'$.spec.localGrants.',JSON_QUOTE(grantee.principal)))=CAST(_utf8mb4'true' AS JSON); END IF; END IF; END"
    )
    op.execute(
        "CREATE TRIGGER trg_plugin_auth_grant_delete AFTER DELETE ON kinds FOR EACH ROW BEGIN IF OLD.kind='ConnectorConnection' AND OLD.namespace='plugin-auth' THEN DELETE FROM plugin_auth_local_grant_index WHERE connection_kind_id=OLD.id; END IF; END"
    )
    op.execute(
        "INSERT INTO plugin_auth_local_grant_index(connection_kind_id,principal_hash,user_id,target_hash) SELECT k.id,UNHEX(SHA2(CAST(grantee.principal AS CHAR CHARACTER SET utf8mb4),256)),k.user_id,CAST(UNHEX(SHA2(CAST(JSON_ARRAY(JSON_EXTRACT(k.json,_utf8mb4'$.spec.sourceIdentity'),JSON_EXTRACT(k.json,_utf8mb4'$.spec.connectorSlug')) AS CHAR CHARACTER SET utf8mb4),256)) AS BINARY(32)) FROM kinds k JOIN JSON_TABLE(COALESCE(JSON_KEYS(JSON_EXTRACT(k.json,_utf8mb4'$.spec.localGrants')),JSON_ARRAY()),'$[*]' COLUMNS(principal LONGTEXT PATH '$')) AS grantee WHERE JSON_TYPE(JSON_EXTRACT(k.json,CONCAT(_utf8mb4'$.spec.localGrants.',JSON_QUOTE(grantee.principal))))=_utf8mb4'BOOLEAN' AND JSON_EXTRACT(k.json,CONCAT(_utf8mb4'$.spec.localGrants.',JSON_QUOTE(grantee.principal)))=CAST(_utf8mb4'true' AS JSON) AND k.kind='ConnectorConnection' AND k.namespace='plugin-auth' AND k.is_active=1 AND JSON_UNQUOTE(JSON_EXTRACT(k.json,'$.spec.status'))='connected' ORDER BY k.id FOR UPDATE OF k ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),target_hash=VALUES(target_hash)"
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER IF EXISTS trg_plugin_auth_grant_insert")
    op.execute("DROP TRIGGER IF EXISTS trg_plugin_auth_grant_update")
    op.execute("DROP TRIGGER IF EXISTS trg_plugin_auth_grant_delete")
    op.execute("DROP TABLE plugin_auth_local_grant_index")
    op.execute(
        "ALTER TABLE kinds DROP INDEX idx_plugin_auth_target, DROP COLUMN plugin_auth_disconnected, ADD INDEX idx_plugin_auth_target (user_id,plugin_auth_target_hash,is_active)"
    )
