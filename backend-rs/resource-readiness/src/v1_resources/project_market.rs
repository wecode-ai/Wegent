// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project-scoped agent picker. A visible chat binding alone never confers
//! delegation, device access or model access on a caller.
mod queries;

use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlService};
use serde_json::{Value, json};
use wegent_project_coordination::cloud_projects::project_access_point_statement;
use wegent_python_compat::py_set_order::SetOrder;

use super::repository::KIND_COLUMNS;
use crate::ResourceReadinessState;
use crate::http_compat::FastApiError;

#[derive(FromMysqlRow)]
struct Project {
    #[mysql(rename = "anon_1")]
    workspace: Option<i64>,
    #[mysql(rename = "anon_3_priority")]
    priority: i64,
    loop_items_status: String,
}

impl Project {
    fn executable_workspace(&self) -> Option<i64> {
        // Owner, Maintainer and Developer satisfy the "execute" action.
        self.workspace.filter(|&id| {
            id != 0 && self.loop_items_status == "active" && (0..=2).contains(&self.priority)
        })
    }
}

#[derive(FromMysqlRow)]
struct Parent {
    kinds_kind: String,
    kinds_is_active: i8,
}

#[derive(FromMysqlRow)]
struct Binding {
    #[mysql(rename = "anon_1")]
    team: i64,
}

#[derive(FromMysqlRow)]
struct Agent {
    id: i64,
    user_id: i64,
    name: String,
    user_name: Option<String>,
    display_name: Option<Json<Value>>,
    example: Option<super::market::CatalogText>,
    description: Option<super::market::CatalogText>,
    category: Option<super::market::CatalogText>,
    project_grant: Option<i64>,
    device: Option<i64>,
    model: Option<i64>,
}

impl Agent {
    fn response(self, user: i32) -> Value {
        let shared = self.user_id != i64::from(user);
        let name = self
            .display_name
            .as_ref()
            .and_then(|v| v.0.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&self.name);
        // response_model_exclude_unset: the picker never expands environments.
        json!({
            "runtime": null,
            "example": if shared { None } else { self.example },
            "capability_description": self.description,
            "category": self.category,
            "has_fixed_device": self.device.unwrap_or_default() != 0,
            "has_fixed_model": self.model.unwrap_or_default() != 0,
            "shared": shared,
            "can_delegate": self.project_grant.is_some(),
            "can_maintain": false,
            "id": self.id.to_string(),
            "name": name,
            "team_id": self.id,
            "owner_type": "user",
            "owner_id": self.user_id.to_string(),
            "owner_name": self.user_name.unwrap_or_default(),
            "status": "unchecked",
            "workspace_ids": [],
        })
    }
}

async fn agents(mysql: &MysqlService, user: i32, project: i64) -> MysqlResult<Vec<Value>> {
    // check_project(include_sources=False) uses the role projection directly.
    let access: Option<Project> = mysql
        .fetch_optional(project_access_point_statement(user, project), ())
        .await?;
    let Some(workspace) = access.and_then(|p| p.executable_workspace()) else {
        return Ok(vec![]);
    };
    let parent: Option<Parent> = mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = ?"),
            (workspace,),
        )
        .await?;
    if !parent.is_some_and(|p| p.kinds_kind == "CollaborationWorkspace" && p.kinds_is_active != 0) {
        return Ok(vec![]);
    }
    let bindings: Vec<Binding> = mysql
        .fetch_all(queries::bindings(user, project, workspace), ())
        .await?;
    let allowed: SetOrder = bindings.into_iter().map(|b| b.team).collect();
    if allowed.is_empty() {
        return Ok(vec![]);
    }
    let rows: Vec<Agent> = mysql
        .fetch_all(queries::market(user, project, &allowed), ())
        .await?;
    Ok(rows.into_iter().map(|r| r.response(user)).collect())
}

pub(super) async fn list(
    state: &ResourceReadinessState,
    user: i64,
    project: &str,
) -> Result<Value, FastApiError> {
    let user = i32::try_from(user).map_err(|_| FastApiError::unhandled())?;
    // The project key also participates in exact string grant comparisons.
    let agents = match project.parse::<i64>() {
        Ok(id) if id >= 0 && id.to_string() == project => {
            agents(&state.mysql, user, id).await.map_err(|error| {
                tracing::error!(%error,"project agent catalog read failed");
                FastApiError::unhandled()
            })?
        }
        _ => vec![],
    };
    Ok(json!({"agents":agents,"execution_environments":[]}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_execute_requires_developer_and_active_parent_reference() {
        let mut p = Project {
            workspace: Some(7),
            priority: 2,
            loop_items_status: "active".into(),
        };
        assert_eq!(p.executable_workspace(), Some(7));
        for priority in [3, 4, 5, -1] {
            p.priority = priority;
            assert_eq!(p.executable_workspace(), None);
        }
        p.priority = 1;
        p.loop_items_status = "inactive".into();
        assert_eq!(p.executable_workspace(), None);
        p.loop_items_status = "active".into();
        p.workspace = None;
        assert_eq!(p.executable_workspace(), None);
    }
    #[test]
    fn project_grant_never_exposes_owner_runtime_or_example_to_others() {
        let row = Agent {
            id: 3,
            user_id: 7,
            name: "team".into(),
            user_name: None,
            display_name: Some(Json(json!("  "))),
            example: Some("example".into()),
            description: None,
            category: None,
            project_grant: Some(3),
            device: Some(1),
            model: Some(0),
        };
        let a = row.response(9);
        assert_eq!(a["name"], "team");
        assert_eq!(a["id"], "3");
        assert_eq!(a["team_id"], 3);
        assert_eq!(a["can_delegate"], true);
        assert_eq!(a["has_fixed_device"], true);
        assert_eq!(a["has_fixed_model"], false);
        assert_eq!(a["can_maintain"], false);
        assert!(a["example"].is_null() && a["runtime"].is_null());
        assert!(a.get("execution_environment_ids").is_none());
    }
    #[test]
    fn project_scope_filters_visibility_and_deduplicates_binding_ids() {
        let bindings = queries::bindings(5, 7, 11);
        assert!(bindings.contains("!= 'private' OR loop_items.created_by_user_id = 5"));
        assert!(bindings.contains("THEN '7' ELSE '11'"));
        let market = queries::market(5, 7, &[2, 2].into_iter().collect());
        assert!(market.contains(
            "kinds.id IN (2)) AND (kinds.user_id = 5 OR anon_1.resource_id IS NOT NULL)"
        ));
        assert!(market.contains("CAST(resource_members.entity_id AS BINARY) = '7'"));
        assert!(!market.contains("shellRef"));
    }
}
