// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Issue collaboration group directory and single-group roster.
use crate::{ResourceReadinessState, http_compat::FastApiError};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlService};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_access::workspace_visibility::readable_workspace_ids_sql;
use wegent_project_coordination::cloud_projects::{
    members, project_access_point_statement, role_for_priority,
};

#[derive(FromMysqlRow)]
struct Access {
    #[mysql(rename = "anon_1")]
    workspace: Option<i64>,
    #[mysql(rename = "anon_3_priority")]
    priority: i64,
    loop_items_status: String,
}

impl Access {
    fn executable_workspace(self) -> Option<i64> {
        self.workspace.filter(|&id| {
            id != 0
                && self.loop_items_status == "active"
                && role_for_priority(self.priority)
                    .is_some_and(|role| members::has_permission(role, "Developer"))
        })
    }
}

async fn project_scope(
    mysql: &MysqlService,
    user: i32,
    project: i64,
) -> MysqlResult<Option<(i64, String)>> {
    let access: Option<Access> = mysql
        .fetch_optional(project_access_point_statement(user, project), ())
        .await?;
    let Some(workspace) = access.and_then(Access::executable_workspace) else {
        return Ok(None);
    };
    let Some(parent) = members::workspace_kind(mysql, Some(workspace))
        .await?
        .filter(|p| p.kind == "CollaborationWorkspace" && p.is_active)
    else {
        return Ok(None);
    };
    let readable = parent.user_id == user
        || members::approved_membership(mysql, "Workspace", workspace, user)
            .await?
            .is_some();
    Ok(Some((
        workspace,
        project_grants(project, workspace, readable),
    )))
}

fn project_grants(project: i64, workspace: i64, readable: bool) -> String {
    let scope = format!(
        "resource_members.entity_type = 'project' AND resource_members.entity_id = '{project}' AND kinds.namespace = 'projects/{project}'"
    );
    if readable {
        format!(
            "({scope} OR resource_members.entity_type = 'workspace' AND resource_members.entity_id = '{workspace}' AND kinds.namespace = 'workspaces/{workspace}')"
        )
    } else {
        scope
    }
}

fn workspace_grants(user: i32) -> String {
    // The group projection and grant-id cast occupy the first four aliases.
    let ids = readable_workspace_ids_sql(user)
        .replace("anon_1.id FROM", "anon_1.id AS id FROM")
        .replace("anon_1", "anon_5")
        .replace("anon_2", "anon_6");
    format!(
        "resource_members.entity_type = 'workspace' AND resource_members.entity_id IN \
        (SELECT CAST(anon_4.id AS CHAR) COLLATE utf8mb4_unicode_ci AS anon_3 FROM ({ids}) AS anon_4)"
    )
}

fn statement(scope: &str, group: Option<i64>) -> String {
    let (roster, tail) = match group {
        Some(id) => (
            r#"JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"members\"')"#,
            format!("AND kinds.id = {id}"),
        ),
        None => ("NULL", "ORDER BY kinds.name, kinds.id".to_owned()),
    };
    let leader = r#"JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"leader\"')"#;
    format!(
        "SELECT resource_members.entity_id, kinds.id, kinds.name, {leader} AS anon_1, {roster} AS anon_2 \
        FROM kinds INNER JOIN resource_members ON kinds.id = resource_members.resource_id \
        WHERE {scope} AND resource_members.resource_type = 'CollaborationGroup' AND \
        resource_members.status = 'approved' AND resource_members.`role` IN ('Owner', 'Maintainer', 'Developer') \
        AND kinds.kind = 'CollaborationGroup' AND kinds.is_active IS true {tail}"
    )
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Human,
    Agent,
}

fn snowflake<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    match Value::deserialize(de)? {
        Value::String(s) => Ok(s),
        Value::Number(n) => Ok(n.to_string()),
        _ => Err(serde::de::Error::custom("invalid member id")),
    }
}

#[derive(Deserialize, Serialize)]
struct Member {
    kind: Kind,
    #[serde(deserialize_with = "snowflake")]
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    responsibility: Option<String>,
}

#[derive(FromMysqlRow)]
struct Group {
    entity_id: String,
    id: i64,
    name: String,
    #[mysql(rename = "anon_1")]
    leader: Json<Member>,
    #[mysql(rename = "anon_2")]
    members: Option<Json<Option<Vec<Member>>>>,
}

impl Group {
    fn response(self, workspace: Option<i64>, roster: bool) -> Value {
        let mut entry = json!({
            "id":self.id.to_string(),
            "workspace_id":workspace.map(|id|id.to_string()).unwrap_or(self.entity_id),
            "name":self.name,
            "leader":self.leader.0,
        });
        if roster {
            entry["members"] = json!(self.members.and_then(|m| m.0).unwrap_or_default());
        }
        entry
    }
}

async fn entries(
    mysql: &MysqlService,
    user: i32,
    project: Option<&str>,
    group: Option<i64>,
) -> MysqlResult<Vec<Value>> {
    let (workspace, scope) = if let Some(key) = project {
        let Some(id) = key
            .parse::<i64>()
            .ok()
            .filter(|&id| id >= 0 && id.to_string() == key)
        else {
            return Ok(vec![]);
        };
        let Some((workspace, scope)) = project_scope(mysql, user, id).await? else {
            return Ok(vec![]);
        };
        (Some(workspace), scope)
    } else {
        (None, workspace_grants(user))
    };
    let rows: Vec<Group> = mysql.fetch_all(statement(&scope, group), ()).await?;
    Ok(rows
        .into_iter()
        .map(|g| g.response(workspace, group.is_some()))
        .collect())
}

pub(super) async fn list(
    state: &ResourceReadinessState,
    user: i64,
    project: Option<&str>,
    group: Option<i64>,
) -> Result<Value, FastApiError> {
    let user = i32::try_from(user).map_err(|_| FastApiError::unhandled())?;
    let groups = entries(&state.mysql, user, project, group)
        .await
        .map_err(|error| {
            tracing::error!(%error,"issue group catalog read failed");
            FastApiError::unhandled()
        })?;
    Ok(json!({"collaboration_groups":groups,"agents":[],"execution_environments":[]}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grants_and_projection() {
        let directory = statement(&workspace_grants(31), None);
        assert!(directory.contains("NULL AS anon_2"));
        assert!(directory.contains("kinds.user_id = 31 UNION ALL"));
        assert!(directory.ends_with("ORDER BY kinds.name, kinds.id"));
        assert!(!directory.contains("namespace"));
        let scoped = statement(&project_grants(7, 8, true), Some(23));
        assert!(scoped.contains("projects/7' OR resource_members.entity_type = 'workspace'"));
        assert!(scoped.contains("workspaces/8') AND resource_members.resource_type"));
        assert!(scoped.contains(r#"$.\"members\""#));
        assert!(scoped.ends_with("AND kinds.id = 23"));
        assert!(!project_grants(7, 8, false).contains("workspace"));
    }
    #[test]
    fn require_execute_and_parent() {
        let access = |priority, workspace| {
            Access {
                workspace,
                priority,
                loop_items_status: "active".into(),
            }
            .executable_workspace()
        };
        assert_eq!(access(2, Some(7)), Some(7));
        assert_eq!(access(3, Some(7)), None);
        assert_eq!(access(0, None), None);
    }
    #[test]
    fn roster_and_unset_fields() {
        let row = || Group {
            entity_id: "7".into(),
            id: 13,
            name: "Design".into(),
            leader: Json(
                serde_json::from_value(json!({"kind":"agent","id":22,"name":"","extra":1}))
                    .unwrap(),
            ),
            members: None,
        };
        let directory = row().response(None, false);
        assert_eq!(
            directory,
            json!({"id":"13","workspace_id":"7","name":"Design","leader":{"kind":"agent","id":"22","name":""}})
        );
        let roster = row().response(Some(8), true);
        assert_eq!(roster["workspace_id"], "8");
        assert_eq!(roster["members"], json!([]));
    }
}
