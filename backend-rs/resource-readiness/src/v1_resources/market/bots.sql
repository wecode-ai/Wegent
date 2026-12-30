SELECT kinds.user_id, kinds.namespace, kinds.name, CASE JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"execution_policy\"'), '$.\"mode\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"execution_policy\"'), '$.\"mode\"')) END AS anon_1, CASE JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"model_policy\"'), '$.\"mode\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"model_policy\"'), '$.\"mode\"')) END AS anon_2, CASE JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"shellRef\"'), '$.\"name\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"shellRef\"'), '$.\"name\"')) END AS anon_3,
  JSON_EXTRACT(ghost.json, '$.spec.mcpServers.*.headers."X-Connector-App"') AS connector_slugs
FROM kinds
LEFT JOIN kinds AS ghost ON ghost.kind = 'Ghost' AND ghost.is_active IS TRUE
  AND ghost.user_id = kinds.user_id
  AND ghost.namespace = COALESCE(JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.ghostRef.namespace')), 'default')
  AND ghost.name = JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.ghostRef.name'))
WHERE kinds.kind = 'Bot' AND kinds.is_active IS true
