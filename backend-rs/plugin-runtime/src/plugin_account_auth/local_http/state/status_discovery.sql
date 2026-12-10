SELECT id, name, json, is_active
FROM kinds
WHERE plugin_auth_target_hash = CAST(
    UNHEX(SHA2(CAST(JSON_ARRAY(?, ?) AS CHAR CHARACTER SET utf8mb4), 256))
    AS BINARY(32)
)
    AND is_active = 1
    AND user_id = ?
    AND kind = 'ConnectorConnection'
    AND namespace = 'plugin-auth'
    AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.sourceIdentity')) = ?
    AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.connectorSlug')) = ?
ORDER BY (
    JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.status')) = 'connected'
    AND JSON_EXTRACT(json, ?) = true
) DESC,
    (JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.status')) = 'disconnected') DESC,
    id
LIMIT 2
