SELECT kinds.id, kinds.user_id, kinds.name, users.user_name, JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"metadata\"'), '$.\"displayName\"') AS display_name, CASE WHEN (kinds.user_id = {user}{delegated}) THEN
    JSON_ARRAY(JSON_OBJECT('botRef', JSON_EXTRACT(kinds.json, COALESCE(
        REPLACE(JSON_UNQUOTE(JSON_SEARCH(kinds.json, 'one', 'leader', NULL, '$.spec.members[*].role')), '.role', '.botRef'),
        '$.spec.members[0].botRef'
    )))) END AS members, CASE WHEN (kinds.user_id = {user}) THEN CASE JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"quick_phrases\"'), '$[0]') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"quick_phrases\"'), '$[0]')) END END AS example, CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"description\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"description\"')) END AS description, CASE JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"metadata\"'), '$.\"labels\"'), '$.\"collaboration_category\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"metadata\"'), '$.\"labels\"'), '$.\"collaboration_category\"')) END AS category
FROM kinds LEFT OUTER JOIN users ON users.id = kinds.user_id
WHERE kinds.kind = 'Team' AND kinds.is_active IS true AND (kinds.namespace NOT LIKE concat('projects/', '%')) AND kinds.id IN (SELECT kinds.id
FROM kinds
WHERE kinds.user_id = {user} AND kinds.kind = 'Team'{shared}) ORDER BY kinds.name, kinds.id
