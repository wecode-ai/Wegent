//! The approved CP contract for migrated project reads.

use brz_mysql::{FromMysqlRow, Mysql, MysqlRow};
use serde_json::{Value, json};

use super::{
    CloudProjectBody, LOOP_ITEMS_COLUMNS, ProjectListRow, WorkspaceContext, role_for_priority,
};

#[derive(serde::Serialize)]
pub struct CollaborativeProjectList {
    pub items: Vec<CollaborativeProject>,
}

#[derive(serde::Serialize)]
pub struct CollaborativeProject {
    #[serde(flatten)]
    project: CloudProjectBody,
    workspace_access_role: Option<String>,
    permission_sources: Vec<Value>,
}

pub fn access_sql(user_id: i32, project_id: Option<i64>, workspace_id: Option<i64>) -> String {
    let sql = scoped_access_sql(user_id, project_id, workspace_id, LOOP_ITEMS_COLUMNS);
    format!("{sql} ORDER BY loop_items.updated_at DESC, loop_items.id")
}

/// Navigation reveals the workspace identity only, never the projects or grants.
pub fn readable_workspace_sql(user_id: i32, workspace_id: i64) -> String {
    let sql = scoped_access_sql(user_id, None, Some(workspace_id), "1 AS readable");
    format!("SELECT EXISTS ({sql})")
}

fn scoped_access_sql(
    user_id: i32,
    project_id: Option<i64>,
    workspace_id: Option<i64>,
    columns: &str,
) -> String {
    // Narrow candidates first, but count all approved parents of each candidate.
    // Filtering entity_id directly in parents would hide ambiguous ownership.
    let parent_filter = workspace_id
        .map(|id| {
            format!(
                " AND resource_id IN (SELECT resource_id FROM resource_members
        WHERE entity_type='workspace' AND entity_id='{id}' AND status='approved'
        AND resource_type='CloudProject')"
            )
        })
        .unwrap_or_default();
    let membership_filter = workspace_id
        .map(|id| {
            format!(
        "AND ((resource_type='CloudProject' AND resource_id IN (SELECT project_id FROM parents))
          OR (resource_type='Workspace' AND resource_id={id}))"
    )
        })
        .unwrap_or_default();
    include_str!("collaboration_access.sql")
        .replace("{parent_filter}", &parent_filter)
        .replace("{membership_filter}", &membership_filter)
        .replace("{candidate_filter}", "")
        .replace("{columns}", columns)
        .replace("{user_id}", &user_id.to_string())
        .replace(
            "{project_filter}",
            &project_id
                .map(|id| format!("AND loop_items.id = '{id}'"))
                .unwrap_or_default(),
        )
        .replace(
            "{workspace_filter}",
            &workspace_id
                .map(|id| format!("AND access.workspace_id = {id}"))
                .unwrap_or_default(),
        )
}

/// Limit project and membership lookups to the requested IDs and their parents.
pub fn access_sql_for_project_ids(user_id: i32, project_ids: &[i64]) -> String {
    // The caller has parsed every project identifier as a signed integer.
    let ids = project_ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let quoted = project_ids
        .iter()
        .map(|id| format!("'{id}'"))
        .collect::<Vec<_>>()
        .join(",");
    // The parents CTE yields at most one row per project. For a single
    // project, scalar equality lets MySQL seek the workspace grant by key.
    let parent_operator = if project_ids.len() == 1 { "=" } else { "IN" };
    include_str!("collaboration_access.sql")
        .replace("{columns}", LOOP_ITEMS_COLUMNS)
        .replace("{user_id}", &user_id.to_string())
        .replace("{parent_filter}", &format!(" AND resource_id IN ({ids})"))
        .replace(
            "{membership_filter}",
            &format!("AND ((resource_type='CloudProject' AND resource_id IN ({ids})) OR (resource_type='Workspace' AND resource_id {parent_operator} (SELECT workspace_id FROM parents)))"),
        )
        .replace(
            "{candidate_filter}",
            &format!(" AND loop_items.id IN ({quoted})"),
        )
        .replace("{project_filter}", "")
        .replace("{workspace_filter}", "")
}

pub struct AuthorizedProject {
    pub project: ProjectListRow,
    pub priority: i64,
    pub workspace: WorkspaceContext,
    pub workspace_priority: Option<i64>,
    pub sources: Vec<Value>,
    pub public: bool,
}

impl AuthorizedProject {
    pub fn response(&self, user_id: i32, user_name: &str) -> CollaborativeProject {
        let project = super::response::project_response(
            &self.project,
            user_id,
            user_name,
            role_for_priority(self.priority).expect("access query restricts priority"),
            self.public.then_some("Viewer"),
            Some(&self.workspace),
        );
        CollaborativeProject {
            project,
            workspace_access_role: self
                .workspace_priority
                .and_then(role_for_priority)
                .map(str::to_owned),
            permission_sources: self.sources.clone(),
        }
    }
}

async fn workspace_role(
    mysql: &impl Mysql,
    workspace: Option<i64>,
    actor: i32,
) -> brz_mysql::MysqlResult<Option<String>> {
    use super::members;
    let Some(row) = members::workspace_kind(mysql, workspace).await? else {
        return Ok(None);
    };
    if !row.is_active || row.kind != "CollaborationWorkspace" {
        return Ok(None);
    }
    if row.user_id == actor {
        return Ok(Some("Owner".into()));
    }
    Ok(
        members::approved_membership(mysql, "Workspace", row.id, actor)
            .await?
            .map(|m| members::collaboration_role(&m.role).to_owned()),
    )
}

/// The committed entity is refreshed separately from the caller's current
/// access. A permission revoked during the write must not leak the response.
pub(super) async fn updated_project_response(
    mysql: &impl Mysql,
    id: i64,
    actor: i32,
    name: &str,
    project: ProjectListRow,
) -> brz_mysql::MysqlResult<Option<CollaborativeProject>> {
    use super::{members, read};
    let Some(row): Option<MysqlRow> = mysql
        .fetch_optional(super::project_access_point_statement(actor, id), ())
        .await?
    else {
        return Ok(None);
    };
    let priority: i64 = row.get_required("anon_3_priority")?;
    let Some(role) = role_for_priority(priority) else {
        return Ok(None);
    };
    let workspace: Option<i64> = row.get("anon_1")?;
    let inherited = workspace_role(mysql, workspace, actor).await?;
    let direct = members::approved_membership(mysql, "CloudProject", id, actor).await?;
    let mut sources = Vec::new();
    let mode = project
        .metadata
        .as_ref()
        .and_then(|m| m.0.value.as_ref())
        .map_or("inherit", |m| m.membership_mode());
    if let (Some(parent), Some(grant)) = (workspace, inherited.as_deref())
        && (mode == "inherit" || members::has_permission(grant, "Maintainer"))
    {
        sources.push(json!({"type":"workspace","workspace_id":parent.to_string(),"role":members::collaboration_role(grant)}));
    }
    if let Some(grant) = direct {
        sources.push(json!({"type":"direct","role":members::collaboration_role(&grant.role)}));
    }
    if sources.is_empty() {
        sources.push(json!({"type":"public","role":"Viewer"}));
    }
    let ids = std::slice::from_ref(&project.id);
    let contexts = read::parent_contexts(mysql, ids).await?;
    let grants = read::all_user_grant_roles(mysql, ids).await?;
    let Some(parent) = contexts.get(&project.id) else {
        return Ok(None);
    };
    Ok(Some(CollaborativeProject {
        project: super::response::project_response(
            &project,
            actor,
            name,
            role,
            grants.get(&project.id).map(String::as_str),
            Some(parent),
        ),
        workspace_access_role: workspace_role(mysql, workspace, actor).await?,
        permission_sources: sources,
    }))
}

pub async fn authorized_projects<M: Mysql>(
    mut mysql: &M,
    user_id: i32,
    project_id: Option<i64>,
    workspace_id: Option<i64>,
) -> Result<Vec<AuthorizedProject>, brz_mysql::MysqlError> {
    authorized_projects_on(&mut mysql, user_id, project_id, workspace_id).await
}

pub async fn authorized_projects_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    user_id: i32,
    project_id: Option<i64>,
    workspace_id: Option<i64>,
) -> Result<Vec<AuthorizedProject>, brz_mysql::MysqlError> {
    let rows: Vec<MysqlRow> = query
        .fetch_all(access_sql(user_id, project_id, workspace_id), ())
        .await?;
    project_access_rows(rows)
}

pub(super) async fn authorized_project_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    user_id: i32,
    project_id: i64,
) -> Result<Option<AuthorizedProject>, brz_mysql::MysqlError> {
    let rows = query
        .fetch_all(access_sql_for_project_ids(user_id, &[project_id]), ())
        .await?;
    Ok(project_access_rows(rows)?.into_iter().next())
}

fn project_access_rows(
    rows: Vec<MysqlRow>,
) -> Result<Vec<AuthorizedProject>, brz_mysql::MysqlError> {
    rows.into_iter()
        .map(|row| {
            let workspace_id: i64 = row.get_required("workspace_id")?;
            let workspace = WorkspaceContext {
                id: workspace_id.to_string(),
                name: row.get_required("workspace_name")?,
                public_id: row
                    .get::<String>("workspace_public_id")?
                    .unwrap_or_default(),
            };
            let direct: Option<i64> = row.get("direct_priority")?;
            let inherited: Option<i64> = row.get("inherited_priority")?;
            let public: Option<i64> = row.get("public_priority")?;
            let mut sources = Vec::new();
            if let Some(role) = inherited.and_then(role_for_priority) {
                sources
                    .push(json!({"type": "workspace", "workspace_id": workspace.id, "role": role}));
            }
            if let Some(role) = direct.and_then(role_for_priority) {
                sources.push(json!({"type": "direct", "role": role}));
            }
            if sources.is_empty() && public.is_some() {
                sources.push(json!({"type": "public", "role": "Viewer"}));
            }
            let priority = row.get_required("anon_1_priority")?;
            let workspace_priority = row.get("workspace_priority")?;
            Ok(AuthorizedProject {
                project: ProjectListRow::from_mysql_row(row)?,
                priority,
                workspace,
                workspace_priority,
                sources,
                public: public.is_some(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_mysql::Json;

    #[tokio::test]
    async fn authorized_point_and_list_queries_keep_the_full_access_projection() {
        for (project_id, workspace_id) in [(Some(1001), None), (None, Some(2001))] {
            let mysql = crate::sql_test_support::KindQueryCapture::default();
            assert!(
                authorized_projects(&mysql, 52, project_id, workspace_id)
                    .await
                    .unwrap()
                    .is_empty()
            );
            let queries = mysql.queries();
            assert_eq!(queries.len(), 1);
            let sql = &queries[0].sql;
            for column in [
                "access.workspace_id",
                "access.workspace_name",
                "access.workspace_public_id",
                "access.workspace_priority",
                "access.direct_priority",
                "access.inherited_priority",
                "access.public_priority",
            ] {
                assert!(sql.contains(column), "missing access projection: {column}");
            }
            assert!(sql.contains("caller.id = 52 AND caller.is_active = true"));
            assert_eq!(
                sql.contains("AND loop_items.id = '1001'"),
                project_id.is_some()
            );
            assert_eq!(
                sql.contains("AND access.workspace_id = 2001"),
                workspace_id.is_some()
            );
        }
    }

    fn restricted_project_access(
        priority: i64,
        workspace_priority: Option<i64>,
        sources: Vec<Value>,
    ) -> AuthorizedProject {
        AuthorizedProject {
            project: ProjectListRow {
                id: "1001".to_owned(),
                public_id: Some("project-public".to_owned()),
                project_key: Some("CP".to_owned()),
                name: Some("Restricted project".to_owned()),
                description: None,
                created_by_user_id: Some(7),
                status: "active".to_owned(),
                version: 1,
                created_at: None,
                updated_at: None,
                metadata: Some(Json(json!({"membership_mode": "restricted"}).into())),
            },
            priority,
            workspace: WorkspaceContext {
                id: "42".to_owned(),
                public_id: "parent-public".to_owned(),
                name: "Parent".to_owned(),
            },
            workspace_priority,
            sources,
            public: false,
        }
    }

    #[test]
    fn cp02_cp06_cp13_cp20_administration_response_preserves_authorization_sources() {
        for (workspace_priority, workspace_role, sources) in [
            (
                Some(0),
                json!("Owner"),
                json!([{"type": "workspace", "workspace_id": "42", "role": "Maintainer"}]),
            ),
            (
                Some(1),
                json!("Maintainer"),
                json!([{"type": "workspace", "workspace_id": "42", "role": "Maintainer"}]),
            ),
            (
                None,
                Value::Null,
                json!([{"type": "direct", "role": "Maintainer"}]),
            ),
        ] {
            let access = restricted_project_access(
                1,
                workspace_priority,
                sources.as_array().unwrap().clone(),
            );
            let body = serde_json::to_value(access.response(7, "project-creator")).unwrap();
            assert_eq!(body["access_role"], "Maintainer");
            assert_eq!(body["workspace_access_role"], workspace_role);
            assert_eq!(body["permission_sources"], sources);
            assert_eq!(body["membership_mode"], "restricted");
            assert_eq!(body["workspace_context"]["id"], "42");
            assert_eq!(body["public_access"], Value::Null);
        }
    }

    #[test]
    fn refreshed_project_emits_current_permissions_and_one_membership_mode() {
        let sources = vec![
            json!({"type":"workspace","workspace_id":"42","role":"Maintainer"}),
            json!({"type":"direct","role":"Developer"}),
        ];
        let mut access = restricted_project_access(1, Some(0), sources.clone());
        access.project.name = Some("Renamed".to_owned());
        access.project.version = 8;
        access.public = true;
        // A Value projection silently loses duplicate keys from flattened
        // structs. Check the serialized response before decoding it.
        let raw = serde_json::to_string(&access.response(7, "current")).unwrap();
        assert_eq!(raw.matches(r#""membership_mode":"#).count(), 1);
        let body: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(body["name"], "Renamed");
        assert_eq!(body["version"], 8);
        assert_eq!(body["membership_mode"], "restricted");
        assert_eq!(body["workspace_access_role"], "Owner");
        assert_eq!(body["access_role"], "Maintainer");
        assert_eq!(body["permission_sources"], Value::Array(sources));
        assert_eq!(body["public_access"], json!({"role":"Viewer"}));
    }

    #[test]
    fn cp04_cp07_cp20_guest_response_keeps_parent_navigation_without_space_authority() {
        let mut access = restricted_project_access(
            2,
            None,
            vec![json!({"type": "direct", "role": "Developer"})],
        );
        access.project.created_by_user_id = Some(8);
        access.public = true;
        let body = serde_json::to_value(access.response(7, "guest")).unwrap();
        assert_eq!(body["access_role"], "Developer");
        assert_eq!(body["workspace_context"]["id"], "42");
        assert_eq!(body["workspace_access_role"], Value::Null);
        assert_eq!(body["membership_mode"], "restricted");
        assert_eq!(
            body["permission_sources"],
            json!([{"type": "direct", "role": "Developer"}])
        );
        assert_eq!(body["public_access"], json!({"role": "Viewer"}));
    }
}
