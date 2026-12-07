//! The approved CP contract for migrated project reads.

use std::sync::OnceLock;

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
    membership_mode: String,
    workspace_access_role: Option<String>,
    permission_sources: Vec<Value>,
}

pub(super) fn access_projection() -> &'static str {
    static COLUMNS: OnceLock<String> = OnceLock::new();
    COLUMNS.get_or_init(|| {
        LOOP_ITEMS_COLUMNS
            .split(", ")
            .map(|column| {
                let (_, label) = column
                    .split_once(" AS ")
                    .expect("labeled loop_items column");
                format!("access.{label}")
            })
            .collect::<Vec<_>>()
            .join(", ")
    })
}

pub fn access_sql(user_id: i32, project_id: Option<i64>, workspace_id: Option<i64>) -> String {
    let project_filter = project_id
        .map(|id| format!(" AND loop_items.id = '{id}'"))
        .unwrap_or_default();
    let parent_filter = project_id
        .map(|id| format!(" AND resource_id = {id}"))
        .unwrap_or_default();
    // Global direct-grant reads start from the caller's grants. Point requests can
    // use either index because both the caller and project are known.
    let direct_index = if project_id.is_none() {
        " FORCE INDEX (idx_resource_members_entity_lookup)"
    } else {
        ""
    };
    let sql = include_str!("collaboration_access.sql")
        .replace("{direct_index}", direct_index)
        .replace("{parent_filter}", &parent_filter)
        .replace("{candidate_filter}", &project_filter)
        .replace("{columns}", LOOP_ITEMS_COLUMNS)
        .replace("{project_columns}", access_projection())
        .replace("{user_id}", &user_id.to_string())
        .replace(
            "{workspace_filter}",
            &workspace_id
                .map(|id| format!("AND access.workspace_id = {id}"))
                .unwrap_or_default(),
        );
    format!("{sql} ORDER BY access.loop_items_updated_at DESC, access.loop_items_id")
}

/// Resolve only the projects referenced by a bounded Issue comment-feed page.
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
    include_str!("collaboration_access.sql")
        .replace("{columns}", LOOP_ITEMS_COLUMNS)
        .replace("{project_columns}", access_projection())
        .replace("{user_id}", &user_id.to_string())
        .replace("{direct_index}", "")
        .replace("{parent_filter}", &format!(" AND resource_id IN ({ids})"))
        .replace(
            "{candidate_filter}",
            &format!(" AND loop_items.id IN ({quoted})"),
        )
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
            membership_mode: self
                .project
                .metadata
                .as_ref()
                .and_then(|m| m.0.value.as_ref())
                .and_then(|m| m.membership_mode.clone())
                .unwrap_or_else(|| "inherit".to_owned()),
            workspace_access_role: self
                .workspace_priority
                .and_then(role_for_priority)
                .map(str::to_owned),
            permission_sources: self.sources.clone(),
        }
    }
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
    query: &mut impl wegent_backend_persistence::mysql_query::MysqlQuery,
    user_id: i32,
    project_id: Option<i64>,
    workspace_id: Option<i64>,
) -> Result<Vec<AuthorizedProject>, brz_mysql::MysqlError> {
    let rows: Vec<MysqlRow> = query
        .fetch_all(access_sql(user_id, project_id, workspace_id), ())
        .await?;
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
            assert_eq!(sql.contains("AND resource_id = 1001"), project_id.is_some());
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
                created_by_user_id: 7,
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
    fn cp04_cp07_cp20_guest_response_keeps_parent_navigation_without_space_authority() {
        let mut access = restricted_project_access(
            2,
            None,
            vec![json!({"type": "direct", "role": "Developer"})],
        );
        access.project.created_by_user_id = 8;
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
