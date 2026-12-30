(
    SELECT 1
    FROM JSON_TABLE(kinds.json, '$.spec.members[*]' COLUMNS (
        value JSON PATH '$'
    )) AS member_ref
    CROSS JOIN kinds AS bot
      ON bot.id = COALESCE(
          (SELECT candidate.id FROM kinds AS candidate
            WHERE candidate.name = member_ref.value ->> '$.botRef.name'
              AND candidate.namespace = COALESCE(member_ref.value ->> '$.botRef.namespace', 'default')
              AND candidate.kind = 'Bot' AND candidate.is_active
              AND (candidate.namespace <> 'default' OR candidate.user_id = kinds.user_id)
            LIMIT 1),
          (SELECT candidate.id FROM kinds AS candidate
            WHERE COALESCE(member_ref.value ->> '$.botRef.namespace', 'default') = 'default'
              AND candidate.name = member_ref.value ->> '$.botRef.name'
              AND candidate.namespace = 'default' AND candidate.user_id = 0
              AND candidate.kind = 'Bot' AND candidate.is_active
            LIMIT 1)
      )
    LEFT JOIN kinds AS personal
      ON personal.name = bot.json ->> '$.spec.shellRef.name'
     AND personal.namespace = COALESCE(bot.json ->> '$.spec.shellRef.namespace', 'default')
     AND personal.user_id = kinds.user_id AND personal.kind = 'Shell' AND personal.is_active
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
            AND grant_ref.entity_id = CAST(COALESCE(ns.id, kinds.user_id) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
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
