// SPDX-License-Identifier: Apache-2.0

//! Project Team authorization is evaluated per live agent binding. A grant
//! for a different binding must never authorize a selected agent.
use super::{KindRow, kind_by_id, workspace_kind};
use brz_mysql::{Mysql, MysqlResult};
use wegent_backend_persistence::sql_support::quote_sql_literal;

pub(crate) async fn require_project_team(
    mysql: &impl Mysql,
    project_id: &str,
    workspace_id: Option<i64>,
    team_id: i64,
    binding_id: Option<&str>,
) -> MysqlResult<Option<KindRow>> {
    let Some(workspace) = workspace_kind(mysql, workspace_id).await? else {
        return Ok(None);
    };
    if workspace.kind != "CollaborationWorkspace" || !workspace.is_active {
        return Ok(None);
    }
    let Some(team) = kind_by_id(mysql, team_id).await? else {
        return Ok(None);
    };
    if team.kind != "Team" || team.is_active == 0 {
        return Ok(None);
    }
    let sql = binding_statement(project_id, workspace.id, team_id, team.user_id, binding_id);
    let valid: Option<Option<i64>> = mysql.fetch_optional(sql, ()).await?;
    Ok((valid.flatten() == Some(1)).then_some(team))
}

fn binding_statement(
    project_id: &str,
    workspace: i64,
    team: i64,
    owner: i64,
    binding: Option<&str>,
) -> String {
    let project = quote_sql_literal(project_id);
    let filter = binding
        .map(|id| format!(" AND loop_items.id = {}", quote_sql_literal(id)))
        .unwrap_or_default();
    let legacy_owner = if owner == 0 {
        String::new()
    } else {
        format!(" AND loop_items.created_by_user_id = {owner}")
    };
    let authorization = r#"JSON_EXTRACT(loop_items.metadata, '$.\"authorization_version\"')"#;
    let version = format!(
        "CASE {authorization} WHEN 'null' THEN NULL ELSE CAST({authorization} AS SIGNED INTEGER) END"
    );
    let team_ref = r#"JSON_EXTRACT(loop_items.metadata, '$.\"wegent_team_id\"')"#;
    format!(
        "SELECT max(CASE WHEN (CAST(resource_members.status AS BINARY) = 'approved' \
        AND CAST(resource_members.`role` AS BINARY) IN ('Owner', 'Maintainer', 'Developer') \
        OR resource_members.id IS NULL AND CASE {authorization} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({authorization}) END IS NULL{legacy_owner}) \
        THEN 1 ELSE 0 END) AS max_1 \nFROM loop_items LEFT OUTER JOIN resource_members ON resource_members.resource_type = 'Team' \
        AND resource_members.resource_id = {team} AND resource_members.entity_type = CASE WHEN ({version} = 3) THEN 'project' ELSE 'workspace' END \
        AND resource_members.entity_id = CASE WHEN ({version} = 3) THEN {project} ELSE '{workspace}' END \
        AND ({version} IS NULL OR {version} != 3 OR CAST(resource_members.resource_type AS BINARY) = 'Team' \
        AND CAST(resource_members.entity_type AS BINARY) = 'project' AND CAST(resource_members.entity_id AS BINARY) = {project}) \n\
        WHERE loop_items.cloud_project_id = {project} AND loop_items.status = 'active' \
        AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
        AND CAST(CASE {team_ref} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({team_ref}) END AS SIGNED INTEGER) = {team}{filter} \
        AND loop_items.resource_type IN ('chat_agent')"
    )
}

#[test]
fn binding_scopes_are_independent_of_grant_version() {
    let specific = binding_statement("42", 17, 22, 7, Some("a'b"));
    assert!(specific.contains("AND loop_items.id = 'a\\'b'"));
    assert!(specific.contains("AND loop_items.created_by_user_id = 7"));
    assert!(specific.contains("THEN '42' ELSE '17' END"));
    let any = binding_statement("42", 17, 22, 0, None);
    assert!(!any.contains("AND loop_items.id ="));
    assert!(!any.contains("loop_items.created_by_user_id"));
    assert!(any.contains("resource_members.id IS NULL"));
}
