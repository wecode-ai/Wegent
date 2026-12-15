SELECT {projection}
FROM (
    SELECT access.*,
           CASE WHEN inherited_priority = 1 THEN 1
                ELSE COALESCE(direct_priority, inherited_priority, public_priority, 5)
           END AS priority
    FROM (
        SELECT {columns}, parents.workspace_id,
               CASE direct.`role` WHEN 'Owner' THEN 1 WHEN 'Maintainer' THEN 1
                    WHEN 'Developer' THEN 2 WHEN 'Reporter' THEN 4 WHEN 'Viewer' THEN 4
               END AS direct_priority,
               CASE
                   WHEN kinds.user_id = {user_id} OR space_member.`role` IN ('Owner', 'Maintainer') THEN 1
                   WHEN COALESCE(
                       CASE JSON_EXTRACT(loop_items.metadata, '$.membership_mode')
                           WHEN 'null' THEN NULL
                           ELSE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, '$.membership_mode'))
                       END, 'inherit'
                   ) = 'inherit'
                   THEN CASE space_member.`role`
                       WHEN 'Developer' THEN 2 WHEN 'Reporter' THEN 4 WHEN 'Viewer' THEN 4
                   END
               END AS inherited_priority,
               CASE WHEN public_grant.resource_id IS NOT NULL THEN 4 END AS public_priority
        FROM loop_items
        STRAIGHT_JOIN (
            SELECT resource_id AS project_id, CAST(MIN(entity_id) AS SIGNED) AS workspace_id
            FROM resource_members
            WHERE resource_type = 'CloudProject' AND entity_type = 'workspace' AND status = 'approved' AND resource_id = {project_id}
            GROUP BY resource_id HAVING COUNT(DISTINCT entity_id) = 1
        ) AS parents ON parents.project_id = CAST(loop_items.id AS SIGNED)
        STRAIGHT_JOIN kinds ON kinds.id = parents.workspace_id AND kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS TRUE
        JOIN users AS caller ON caller.id = {user_id} AND caller.is_active IS TRUE
        LEFT JOIN resource_members AS direct
          ON direct.resource_type = 'CloudProject' AND direct.resource_id = CAST(loop_items.id AS SIGNED)
         AND BINARY loop_items.id = BINARY '{project_id}'
         AND direct.entity_type = 'user' AND direct.entity_id = '{user_id}'
         AND direct.status = 'approved' AND direct.`role` IN ('Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer')
        LEFT JOIN resource_members AS space_member
          ON space_member.resource_type = 'Workspace' AND space_member.resource_id = kinds.id
         AND space_member.entity_type = 'user' AND space_member.entity_id = '{user_id}'
         AND space_member.status = 'approved' AND space_member.`role` IN ('Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer')
        LEFT JOIN resource_members AS public_grant
          ON public_grant.resource_type = 'CloudProject'
         AND public_grant.resource_id = CAST(loop_items.id AS SIGNED)
         AND BINARY loop_items.id = BINARY '{project_id}'
         AND public_grant.entity_type = 'authenticated_users' AND public_grant.entity_id = '*'
         AND public_grant.status = 'approved' AND public_grant.`role` IN ('Developer', 'Viewer')
        WHERE loop_items.resource_type = 'project' AND loop_items.status = 'active' AND loop_items.id = '{project_id}'
    ) AS access
) AS access
WHERE access.priority <= 4
LIMIT 1
