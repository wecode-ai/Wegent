(
    SELECT 1
    FROM JSON_TABLE(kinds.json, '$.spec.members[*]' COLUMNS (
        value JSON PATH '$'
    )) AS member_ref
    CROSS JOIN kinds AS bot
      ON bot.name = member_ref.value ->> '$.botRef.name'
     AND bot.namespace = COALESCE(member_ref.value ->> '$.botRef.namespace', 'default')
     AND bot.user_id = kinds.user_id AND bot.kind = 'Bot' AND bot.is_active
    LEFT JOIN kinds AS personal
      ON personal.name = bot.json ->> '$.spec.shellRef.name'
     AND personal.namespace = COALESCE(bot.json ->> '$.spec.shellRef.namespace', 'default')
     AND personal.user_id = bot.user_id AND personal.kind = 'Shell' AND personal.is_active
    LEFT JOIN namespace AS ns
      ON ns.name = bot.json ->> '$.spec.shellRef.namespace'
     AND ns.name <> 'default' AND ns.is_active
    LEFT JOIN kinds AS builtin
      ON builtin.name = bot.json ->> '$.spec.shellRef.name'
     AND builtin.namespace = 'default' AND builtin.user_id = 0
     AND builtin.kind = 'Shell' AND builtin.is_active
    WHERE COALESCE(
        personal.json ->> '$.spec.shellType', personal.json ->> '$.spec.runtime',
        (SELECT COALESCE(src.json ->> '$.spec.shellType', src.json ->> '$.spec.runtime')
           FROM kinds AS src
           JOIN resource_members AS grant_ref ON grant_ref.resource_id = src.id
          WHERE src.name = bot.json ->> '$.spec.shellRef.name'
            AND src.kind = 'Shell' AND src.user_id <> 0 AND src.is_active
            AND grant_ref.resource_type = 'Shell' AND grant_ref.status = 'approved'
            AND grant_ref.entity_type = CASE WHEN COALESCE(bot.json ->> '$.spec.shellRef.namespace', 'default') = 'default' THEN 'user' WHEN ns.id IS NOT NULL THEN 'namespace' END
            AND grant_ref.entity_id = CAST(COALESCE(ns.id, bot.user_id) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
          ORDER BY src.id LIMIT 1),
        (SELECT COALESCE(scoped.json ->> '$.spec.shellType', scoped.json ->> '$.spec.runtime')
           FROM kinds AS scoped
          WHERE ns.id IS NOT NULL AND scoped.name = bot.json ->> '$.spec.shellRef.name'
            AND scoped.namespace = ns.name AND scoped.kind = 'Shell' AND scoped.is_active
          ORDER BY scoped.id LIMIT 1),
        builtin.json ->> '$.spec.shellType', builtin.json ->> '$.spec.runtime',
        bot.json ->> '$.spec.shellRef.name'
    ) IN ('Dify', 'Agno')
    LIMIT 1
) IS NULL
