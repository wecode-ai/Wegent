// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project bindings and project-scoped grants are distinct authorization checks.
use wegent_python_compat::py_set_order::SetOrder;

fn string_value(expr: &str) -> String {
    format!("CASE {expr} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({expr}) END")
}

pub(super) fn bindings(user: i32, project: i64, workspace: i64) -> String {
    let team = format!(
        "CAST({} AS SIGNED INTEGER)",
        string_value(r#"JSON_EXTRACT(loop_items.metadata, '$.\"wegent_team_id\"')"#)
    );
    let auth = r#"JSON_EXTRACT(loop_items.metadata, '$.\"authorization_version\"')"#;
    let version =
        format!("CASE {auth} WHEN 'null' THEN NULL ELSE CAST({auth} AS SIGNED INTEGER) END");
    let version_text = string_value(auth);
    let visibility = string_value(r#"JSON_EXTRACT(loop_items.metadata, '$.\"visibility\"')"#);
    format!(
        "SELECT {team} AS anon_1 FROM loop_items INNER JOIN kinds ON kinds.id = {team} LEFT OUTER \
         JOIN resource_members ON resource_members.resource_type = 'Team' AND \
         resource_members.resource_id = {team} AND resource_members.entity_type = CASE WHEN \
         ({version} = 3) THEN 'project' ELSE 'workspace' END AND resource_members.entity_id = \
         CASE WHEN ({version} = 3) THEN '{project}' ELSE '{workspace}' END AND ({version} IS NULL \
         OR {version} != 3 OR CAST(resource_members.resource_type AS BINARY) = 'Team' AND \
         CAST(resource_members.entity_type AS BINARY) = 'project' AND \
         CAST(resource_members.entity_id AS BINARY) = '{project}') WHERE \
         loop_items.cloud_project_id = '{project}' AND loop_items.status = 'active' AND \
         (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', \
         '1970-01-01 00:00:01')) AND kinds.kind = 'Team' AND kinds.is_active IS true AND \
         ({visibility} IS NULL OR {visibility} != 'private' OR loop_items.created_by_user_id = \
         {user}) AND (CAST(resource_members.status AS BINARY) = 'approved' AND \
         CAST(resource_members.`role` AS BINARY) IN ('Owner', 'Maintainer', 'Developer') OR \
         resource_members.id IS NULL AND {version_text} IS NULL AND loop_items.created_by_user_id \
         = {user}) AND loop_items.resource_type IN ('chat_agent')"
    )
}

// Both device and model grants must belong to this grant's inviter. A group
// namespace also requires ownership by the Team owner.
fn provided(alias: &str, kind: &str) -> String {
    format!(
        "EXISTS (SELECT resource_members.id FROM resource_members INNER JOIN kinds AS {alias} ON \
         {alias}.id = resource_members.resource_id WHERE resource_members.resource_type = \
         'CollaborationAgent{kind}' AND CAST(resource_members.resource_type AS BINARY) = \
         'CollaborationAgent{kind}' AND CAST(resource_members.status AS BINARY) = 'approved' AND \
         CAST(resource_members.`role` AS BINARY) IN ('Developer') AND resource_members.status = \
         'approved' AND resource_members.entity_type = 'agent_grant' AND \
         CAST(resource_members.entity_type AS BINARY) = 'agent_grant' AND \
         resource_members.entity_id = (CAST(anon_2.grant_id AS CHAR) COLLATE utf8mb4_unicode_ci) \
         AND CAST(resource_members.entity_id AS BINARY) = CAST(CAST(anon_2.grant_id AS CHAR) \
         COLLATE utf8mb4_unicode_ci AS BINARY) AND resource_members.invited_by_user_id = \
         anon_2.invited_by_user_id AND {alias}.user_id > 0 AND ({alias}.user_id = kinds.user_id \
         AND {alias}.namespace = 'default' AND CAST({alias}.namespace AS BINARY) = 'default' OR \
         kinds.namespace != 'default' AND CAST({alias}.namespace AS BINARY) = \
         CAST(kinds.namespace AS BINARY) AND (EXISTS (SELECT namespace.id FROM namespace WHERE \
         namespace.name = kinds.namespace AND CAST(namespace.name AS BINARY) = \
         CAST(kinds.namespace AS BINARY) AND namespace.id > 0 AND namespace.is_active IS true AND \
         namespace.level = 'group' AND CAST(namespace.level AS BINARY) = 'group' AND \
         (namespace.owner_user_id = kinds.user_id OR (EXISTS (SELECT resource_members.id FROM \
         resource_members WHERE resource_members.resource_id = namespace.id AND \
         resource_members.resource_type = 'Namespace' AND CAST(resource_members.resource_type AS \
         BINARY) = 'Namespace' AND CAST(resource_members.status AS BINARY) = 'approved' AND \
         CAST(resource_members.`role` AS BINARY) IN ('Owner') AND resource_members.entity_type = \
         'user' AND CAST(resource_members.entity_type AS BINARY) = 'user' AND \
         resource_members.entity_id = (CAST(kinds.user_id AS CHAR) COLLATE utf8mb4_unicode_ci) \
         AND CAST(resource_members.entity_id AS BINARY) = CAST(CAST(kinds.user_id AS CHAR) \
         COLLATE utf8mb4_unicode_ci AS BINARY))))))) AND {alias}.kind = '{kind}' AND \
         CAST({alias}.kind AS BINARY) = '{kind}' AND {alias}.is_active IS true AND \
         json_extract({alias}.json, '$.spec.workspaceOwnerId') IS NULL)"
    )
}

pub(super) fn market(user: i32, project: i64, allowed: &SetOrder) -> String {
    let teams = allowed
        .order()
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let device = provided("kinds_1", "Device");
    let model = provided("kinds_2", "Model");
    let example = string_value(
        r#"JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"quick_phrases\"'), '$[0]')"#,
    );
    let description = string_value(
        r#"JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"description\"')"#,
    );
    let category = string_value(
        r#"JSON_EXTRACT(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"metadata\"'), '$.\"labels\"'), '$.\"collaboration_category\"')"#,
    );
    format!(
        "SELECT kinds.id, kinds.user_id, kinds.name, users.user_name, \
         JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\\\"metadata\\\"'), '$.\\\"displayName\\\"') AS \
         display_name, NULL AS members, CASE WHEN (kinds.user_id = {user}) THEN {example} END AS \
         example, {description} AS description, {category} AS category, anon_1.resource_id AS \
         project_grant, anon_1.device, anon_1.model FROM kinds LEFT OUTER JOIN users ON users.id \
         = kinds.user_id LEFT OUTER JOIN (SELECT anon_2.resource_id AS resource_id, anon_2.`role` \
         AS `role`, {device} AS device, {model} AS model FROM (SELECT resource_members.id AS \
         grant_id, resource_members.resource_id AS resource_id, resource_members.`role` AS \
         `role`, resource_members.invited_by_user_id AS invited_by_user_id FROM resource_members \
         WHERE resource_members.resource_type = 'CollaborationAgent' AND \
         CAST(resource_members.resource_type AS BINARY) = 'CollaborationAgent' AND \
         CAST(resource_members.status AS BINARY) = 'approved' AND CAST(resource_members.`role` AS \
         BINARY) IN ('Developer') AND resource_members.status = 'approved' AND \
         resource_members.entity_type = 'project' AND CAST(resource_members.entity_type AS \
         BINARY) = 'project' AND resource_members.entity_id = '{project}' AND \
         CAST(resource_members.entity_id AS BINARY) = '{project}') AS anon_2 INNER JOIN kinds ON \
         kinds.id = anon_2.resource_id INNER JOIN users ON users.id = kinds.user_id WHERE \
         kinds.kind = 'Team' AND kinds.is_active IS true AND kinds.user_id > 0 AND \
         users.is_active IS true AND (kinds.namespace NOT LIKE concat('projects/', '%')) AND \
         kinds.user_id = anon_2.invited_by_user_id) AS anon_1 ON anon_1.resource_id = kinds.id \
         WHERE kinds.kind = 'Team' AND kinds.is_active IS true AND (kinds.namespace NOT LIKE \
         concat('projects/', '%')) AND kinds.id IN (SELECT kinds.id FROM kinds WHERE kinds.id IN \
         ({teams})) AND (kinds.user_id = {user} OR anon_1.resource_id IS NOT NULL) ORDER BY \
         kinds.name, kinds.id"
    )
}
