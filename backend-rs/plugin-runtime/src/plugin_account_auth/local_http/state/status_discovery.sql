WITH request AS (
    SELECT CAST(? AS SIGNED) AS user_id,
        CAST(? AS CHAR CHARACTER SET utf8mb4) AS source_identity,
        CAST(? AS CHAR CHARACTER SET utf8mb4) AS connector_slug,
        CAST(? AS CHAR CHARACTER SET utf8mb4) AS principal,
        CAST(? AS CHAR CHARACTER SET utf8mb4) AS grant_path
), connected AS (
    SELECT k.id, k.name, k.json, k.is_active
    FROM request r
    JOIN plugin_auth_local_grant_index g
        ON g.user_id = r.user_id
        AND g.target_hash = CAST(UNHEX(SHA2(CAST(JSON_ARRAY(r.source_identity, r.connector_slug)
            AS CHAR CHARACTER SET utf8mb4), 256)) AS BINARY(32))
        AND g.principal_hash = UNHEX(SHA2(r.principal, 256))
    JOIN kinds k ON k.id = g.connection_kind_id
    WHERE k.user_id = r.user_id AND k.kind = 'ConnectorConnection'
        AND k.namespace = 'plugin-auth' AND k.is_active = 1
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.sourceIdentity')) = r.source_identity
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.connectorSlug')) = r.connector_slug
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.status')) = 'connected'
        AND JSON_TYPE(JSON_EXTRACT(k.json, r.grant_path)) = 'BOOLEAN'
        AND JSON_EXTRACT(k.json, r.grant_path) = CAST('true' AS JSON)
    LIMIT 2
), disconnected AS (
    SELECT k.id, k.name, k.json, k.is_active
    FROM request r
    JOIN kinds k ON k.user_id = r.user_id
        AND k.plugin_auth_target_hash = CAST(UNHEX(SHA2(CAST(JSON_ARRAY(r.source_identity, r.connector_slug)
            AS CHAR CHARACTER SET utf8mb4), 256)) AS BINARY(32))
        AND k.is_active = 1 AND k.plugin_auth_disconnected = 1
    WHERE k.kind = 'ConnectorConnection' AND k.namespace = 'plugin-auth'
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.sourceIdentity')) = r.source_identity
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.connectorSlug')) = r.connector_slug
    LIMIT 1
), ungranted AS (
    SELECT k.id, k.name, k.json, k.is_active
    FROM request r
    JOIN kinds k ON k.user_id = r.user_id
        AND k.plugin_auth_target_hash = CAST(UNHEX(SHA2(CAST(JSON_ARRAY(r.source_identity, r.connector_slug)
            AS CHAR CHARACTER SET utf8mb4), 256)) AS BINARY(32))
        AND k.is_active = 1
    WHERE k.kind = 'ConnectorConnection' AND k.namespace = 'plugin-auth'
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.sourceIdentity')) = r.source_identity
        AND JSON_UNQUOTE(JSON_EXTRACT(k.json, '$.spec.connectorSlug')) = r.connector_slug
    LIMIT 1
), candidates AS (
    SELECT * FROM connected
    UNION DISTINCT SELECT * FROM disconnected
    UNION DISTINCT SELECT * FROM ungranted
)
SELECT c.id, c.name, c.json, c.is_active
FROM candidates c CROSS JOIN request r
ORDER BY (
    JSON_UNQUOTE(JSON_EXTRACT(c.json, '$.spec.status')) = 'connected'
    AND JSON_TYPE(JSON_EXTRACT(c.json, r.grant_path)) = 'BOOLEAN'
    AND JSON_EXTRACT(c.json, r.grant_path) = CAST('true' AS JSON)
) DESC,
    (JSON_UNQUOTE(JSON_EXTRACT(c.json, '$.spec.status')) = 'disconnected') DESC,
    c.id
LIMIT 2
