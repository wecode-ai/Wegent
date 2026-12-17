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
    LEFT JOIN kinds AS builtin
      ON builtin.name = bot.json ->> '$.spec.shellRef.name'
     AND builtin.namespace = 'default' AND builtin.user_id = 0
     AND builtin.kind = 'Shell' AND builtin.is_active
    WHERE COALESCE(personal.json ->> '$.spec.shellType', personal.json ->> '$.spec.runtime',
                   builtin.json ->> '$.spec.shellType', builtin.json ->> '$.spec.runtime',
                   bot.json ->> '$.spec.shellRef.name') IN ('Dify', 'Agno')
    LIMIT 1
) IS NULL
