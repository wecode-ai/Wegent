// SPDX-License-Identifier: Apache-2.0

/// Keep ownership and grants disjoint so each branch can start at its user index.
pub fn readable_workspace_ids_sql(user: i32) -> String {
    format!(
        "SELECT anon_1.id FROM (SELECT kinds.id AS id FROM kinds \
         WHERE kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true AND kinds.user_id = {user} \
         UNION ALL SELECT kinds.id AS id FROM kinds INNER JOIN (SELECT resource_members.resource_id AS \
         resource_id, CASE resource_members.`role` WHEN 'Owner' THEN 'Maintainer' WHEN \
         'Reporter' THEN 'Viewer' ELSE resource_members.`role` END AS `role` FROM \
         resource_members WHERE resource_members.resource_type = 'Workspace' AND \
         resource_members.entity_type = 'user' AND resource_members.entity_id = '{user}' AND \
         resource_members.status = 'approved' AND resource_members.`role` IN ('Owner', \
         'Maintainer', 'Developer', 'Viewer', 'Reporter')) AS anon_2 ON anon_2.resource_id = \
         kinds.id WHERE kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true AND \
         kinds.user_id != {user}) AS anon_1"
    )
}
