// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cloud-project collection and point reads with current collaboration permissions.
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Mysql, MysqlRow};
use serde_json::json;

use super::{
    AccessSession, ProjectListRow, WorkspaceContext, collaboration_access, members,
    project_access_point_statement,
};
use crate::ProjectState;
use crate::auth::RuntimeAccount;
use crate::http_compat::FastApiError;

/// `_parent_contexts`: the parent `CollaborationWorkspace` of every listed
/// project in one read, keyed by the project id.
const PARENT_CONTEXTS_SQL: &str = "\
SELECT loop_items.id AS loop_items_id, kinds.id AS kinds_id, kinds.name AS kinds_name, kinds.user_id AS kinds_user_id, CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\\\"metadata\\\"'), '$.\\\"publicId\\\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\\\"metadata\\\"'), '$.\\\"publicId\\\"')) END AS anon_1 \n\
FROM loop_items INNER JOIN (SELECT resource_members.resource_id AS project_id, CAST(min(resource_members.entity_id) AS SIGNED INTEGER) AS workspace_id \
FROM resource_members WHERE resource_members.resource_type = 'CloudProject' AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved' GROUP BY resource_members.resource_id \
HAVING count(distinct(resource_members.entity_id)) = 1) AS anon_2 ON anon_2.project_id = CAST(loop_items.id AS SIGNED INTEGER) INNER JOIN kinds ON kinds.id = anon_2.workspace_id \
WHERE loop_items.id IN ({placeholders}) AND kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true AND loop_items.resource_type IN ('project')";

/// `?, ?, ...` placeholders for one dynamic `IN (...)` list.
fn placeholders(count: usize) -> String {
    vec!["?"; count].join(", ")
}

/// `responses._all_user_grant_roles`: the approved all-signed-in-users grant
/// rows for the listed projects.
const ALL_USER_GRANT_ROLES_SQL: &str = "\
SELECT resource_members.resource_id AS resource_members_resource_id, resource_members.`role` AS resource_members_role \n\
FROM resource_members \n\
WHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id IN ({placeholders}) AND resource_members.entity_type = 'authenticated_users' AND resource_members.entity_id = '*' AND resource_members.status = 'approved' AND resource_members.`role` IN ('Viewer', 'Developer')";

/// `_parent_contexts`: resolve the parent `CollaborationWorkspace` of every
/// listed project. The source skips the query entirely for an empty list.
pub async fn parent_contexts<M: Mysql>(
    mysql: &M,
    project_ids: &[String],
) -> Result<std::collections::HashMap<String, WorkspaceContext>, brz_mysql::MysqlError> {
    if project_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    #[derive(Debug, FromMysqlRow)]
    struct ParentContextRow {
        #[mysql(rename = "loop_items_id")]
        project_id: String,
        /// `kinds.id` — the parent collaboration workspace id.
        #[mysql(rename = "kinds_id")]
        workspace_id: i32,
        #[mysql(rename = "kinds_name")]
        name: String,
        /// `kinds.json.metadata.publicId`, read through the JSON path.
        #[mysql(rename = "anon_1")]
        public_id: Option<Vec<u8>>,
    }
    let placeholder_list = placeholders(project_ids.len());
    let sql = PARENT_CONTEXTS_SQL.replace("{placeholders}", &placeholder_list);
    let rows: Vec<ParentContextRow> = mysql.fetch_all(sql, project_ids.to_vec()).await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let context = WorkspaceContext {
                id: row.workspace_id.to_string(),
                public_id: row
                    .public_id
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                    .unwrap_or_default(),
                name: row.name,
            };
            (row.project_id.to_string(), context)
        })
        .collect())
}

/// `responses._all_user_grant_roles`: the stored role of the approved
/// all-signed-in-users (`authenticated_users`) grant for every listed project.
/// The source skips the query entirely for an empty list.
pub async fn all_user_grant_roles<M: Mysql>(
    mysql: &M,
    project_ids: &[String],
) -> Result<std::collections::HashMap<String, String>, brz_mysql::MysqlError> {
    if project_ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    #[derive(Debug, FromMysqlRow)]
    struct GrantRow {
        /// `resource_members.resource_id` — the cloud project id.
        #[mysql(rename = "resource_members_resource_id")]
        project_id: i64,
        #[mysql(rename = "resource_members_role")]
        role: String,
    }
    let placeholder_list = placeholders(project_ids.len());
    let sql = ALL_USER_GRANT_ROLES_SQL.replace("{placeholders}", &placeholder_list);
    let ids: Vec<i64> = project_ids
        .iter()
        .map(|project_id| {
            project_id
                .parse::<i64>()
                .map_err(|_| brz_mysql::MysqlError::InvalidQuery {
                    reason: format!("project id {project_id:?} is not numeric"),
                })
        })
        .collect::<Result<_, _>>()?;
    let rows: Vec<GrantRow> = mysql.fetch_all(sql, ids).await?;
    Ok(rows
        .into_iter()
        .map(|row| (row.project_id.to_string(), row.role))
        .collect())
}

/// `require_cloud_project_role`: the point form of `project_access_query`,
/// reduced to one row. The accessible active project and the aggregated role
/// priority come from the single statement; `None` means no permission source
/// granted the caller access (the source raises `404 "Cloud project not
/// found"`).
pub struct ProjectAccessRow {
    pub workspace_id: Option<i64>,
    pub project: ProjectListRow,
    pub priority: i64,
}

impl ProjectAccessRow {
    /// The access query already loaded this project in the same request.
    pub fn into_entity(self) -> members::ProjectEntityRow {
        members::ProjectEntityRow {
            id: self.project.id,
            name: self.project.name,
            workspace_id: self.workspace_id,
            metadata: self.project.metadata,
        }
    }
}

/// `require_cloud_project_role` including the `project_sources` reads that the
/// source performs on every access check even when the caller ignores them.
pub async fn project_access_details<M: Mysql>(
    mysql: &M,
    project_id: i64,
    user_id: i32,
    session: AccessSession,
) -> Result<Option<ProjectAccessRow>, brz_mysql::MysqlError> {
    // The source inlines the user and project ids into the statement, so it
    // carries no bind parameters.
    let statement = project_access_point_statement(user_id, project_id);
    let row: Option<MysqlRow> = mysql.fetch_optional(statement, ()).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    // The joined aggregate supplies the caller's role priority and the leading
    // scalar subquery the parent workspace id; read both before the typed
    // project projection consumes the row.
    let priority: i64 = row.get_required("anon_3_priority")?;
    let workspace_id: Option<i64> = row.get("anon_1")?;
    let project = ProjectListRow::from_mysql_row(row)?;
    // `check` resolves permission provenance after the role query.
    members::record_project_sources(mysql, project_id, user_id, workspace_id, user_id, session)
        .await?;
    Ok(Some(ProjectAccessRow {
        project,
        priority,
        workspace_id,
    }))
}

/// [`project_access_details`] reduced to the project row and role priority.
pub async fn project_access<M: Mysql>(
    mysql: &M,
    project_id: i64,
    user_id: i32,
) -> Result<Option<(ProjectListRow, i64)>, brz_mysql::MysqlError> {
    Ok(
        project_access_details(mysql, project_id, user_id, AccessSession::Request)
            .await?
            .map(|access| (access.project, access.priority)),
    )
}

/// `workspace_id` query parameter (`Query(default=None)`): the optional parent
/// workspace filter for `list_cloud_projects`.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
pub struct CloudProjectListQuery {
    pub workspace_id: Option<String>,
}

impl CloudProjectListQuery {
    /// FastAPI parses `workspace_id` as `int | None`; a value that is not an
    /// integer is a 422 validation error.
    fn validated(&self) -> Result<Option<i64>, FastApiError> {
        let Some(workspace_id) = self.workspace_id.as_deref() else {
            return Ok(None);
        };
        workspace_id.parse::<i64>().map(Some).map_err(|_| {
            FastApiError::validation(json!([{
                "type": "int_parsing",
                "loc": ["query", "workspace_id"],
                "msg": "Input should be a valid integer, unable to parse string as an integer",
                "input": workspace_id,
            }]))
        })
    }
}

// Catalog membership, project versions and archive state must reflect writes
// that completed before this request, including permission revocations.
async fn current_catalog<M: Mysql>(
    mysql: &M,
    user_id: i32,
    workspace_id: Option<i64>,
) -> brz_mysql::MysqlResult<Vec<collaboration_access::AuthorizedProject>> {
    mysql
        .with_transaction(async |mut tx| {
            collaboration_access::authorized_projects_on(&mut tx, user_id, None, workspace_id).await
        })
        .await
}

/// GET /api/v1/cloud-projects: the cloud-projects free function, injecting
/// the process-lifetime application state.
#[brz_http_server::get("/api/v1/cloud-projects", group = project_coordination)]
async fn list_cloud_projects(
    #[inject(state)] state: &ProjectState,
    #[auth] current_user: RuntimeAccount,
    query: brz_http_server::Query<CloudProjectListQuery>,
) -> Result<collaboration_access::CollaborativeProjectList, FastApiError> {
    let workspace_id = query.validated()?;
    project_list(
        state,
        current_user.id,
        &current_user.user_name,
        workspace_id,
    )
    .await
}

#[brz_http_server::get("/api/v1/workspaces/:workspace_id/projects", group = project_coordination)]
async fn list_workspace_projects(
    #[inject(state)] state: &ProjectState,
    #[auth] current_user: RuntimeAccount,
    workspace_id: &str,
) -> Result<collaboration_access::CollaborativeProjectList, FastApiError> {
    let id = parse_path_id("workspace_id", workspace_id)?;
    project_list(state, current_user.id, &current_user.user_name, Some(id)).await
}

async fn project_list(
    state: &ProjectState,
    user_id: i32,
    username: &str,
    workspace_id: Option<i64>,
) -> Result<collaboration_access::CollaborativeProjectList, FastApiError> {
    let projects = current_catalog(&state.mysql, user_id, workspace_id)
        .await
        .map_err(internal_error)?;

    let items = projects
        .iter()
        .map(|project| project.response(user_id, username))
        .collect();

    Ok(collaboration_access::CollaborativeProjectList { items })
}

/// GET /api/v1/cloud-projects/{project_id}: the single-cloud-project free
/// function, injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/projects/:project_id", group = project_coordination)]
async fn get_cloud_project_alias(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] current_user: crate::auth::SessionUser,
) -> Result<collaboration_access::CollaborativeProject, FastApiError> {
    cloud_project(
        &state.mysql,
        project_id,
        current_user.id,
        &current_user.user_name,
    )
    .await
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id", group = project_coordination)]
async fn get_cloud_project(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] current_user: RuntimeAccount,
) -> Result<collaboration_access::CollaborativeProject, FastApiError> {
    cloud_project(
        &state.mysql,
        project_id,
        current_user.id,
        &current_user.user_name,
    )
    .await
}

/// `project_id: int` path parameter: FastAPI parses it as an integer and
/// raises a 422 `int_parsing` validation error for any other text.
pub fn parse_project_id(project_id: &str) -> Result<i64, FastApiError> {
    parse_path_id("project_id", project_id)
}

pub(super) fn parse_path_id(field: &str, value: &str) -> Result<i64, FastApiError> {
    value.parse::<i64>().map_err(|_| {
        FastApiError::validation(json!([{
            "type": "int_parsing",
            "loc": ["path", field],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": value,
        }]))
    })
}

/// `404 "Cloud project not found"` raised by `require_cloud_project_role` when
/// no permission source resolves the project.
pub fn cloud_project_not_found() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Cloud project not found")
}

/// Handler body for `GET /api/v1/cloud-projects/{project_id}`.
///
/// Reuse the list policy and response so inherited roles and permission
/// sources remain identical when opening a project or authorizing a Stand-in.
pub async fn cloud_project<M: Mysql>(
    mysql: &M,
    project_id: &str,
    user_id: i32,
    user_name: &str,
) -> Result<collaboration_access::CollaborativeProject, FastApiError> {
    let project_number = parse_project_id(project_id)?;
    let project = mysql
        .with_transaction(async |mut tx| {
            collaboration_access::authorized_project_on(&mut tx, user_id, project_number).await
        })
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    Ok(project.response(user_id, user_name))
}

pub fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "cloud-projects dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cp06_cp13_detail_uses_catalog_authorization_and_denies_missing_access() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
        let empty = |_: &str| (vec![("id", Value::I64(1))], vec![]);
        let writer = MysqlRows::start_results(empty).await;
        let replica = MysqlRows::start_results(empty).await;
        let mysql = brz_mysql::MysqlService::connect_lazy_read_write_with_options(
            &writer.url,
            &replica.url,
            brz_mysql::MysqlServiceOptions::default(),
        )
        .unwrap();
        let result = cloud_project(&mysql, "1001", 52, "historical-creator").await;
        let error = result
            .err()
            .expect("missing authorization must deny access");
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("Cloud project not found"));

        assert!(
            current_catalog(&mysql, 52, Some(42))
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            replica.queries().is_empty(),
            "replica may still grant access"
        );
        let queries = writer.queries();
        assert_eq!(queries.len(), 2);
        let normalize = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            normalize(&queries[0]),
            normalize(&collaboration_access::access_sql_for_project_ids(
                52,
                &[1001]
            ))
        );
        assert_eq!(
            normalize(&queries[1]),
            normalize(&collaboration_access::access_sql(52, None, Some(42)))
        );
    }

    #[tokio::test]
    async fn detail_rejects_invalid_project_id_before_querying_permissions() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let result = cloud_project(&mysql, "invalid", 52, "reader").await;
        let error = result.err().expect("invalid project ID must be rejected");
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&error.validation_detail()).unwrap(),
            json!([{
                "type": "int_parsing",
                "loc": ["path", "project_id"],
                "msg": "Input should be a valid integer, unable to parse string as an integer",
                "input": "invalid",
            }])
        );
        assert!(mysql.queries().is_empty());
    }

    #[test]
    fn placeholders_render_one_marker_per_project() {
        assert_eq!(placeholders(1), "?");
        assert_eq!(placeholders(3), "?, ?, ?");
    }

    #[test]
    fn parent_contexts_statement_queries_every_project() {
        let sql = PARENT_CONTEXTS_SQL.replace("{placeholders}", &placeholders(2));
        assert!(sql.contains("loop_items.id IN (?, ?)"));
        assert!(sql.contains("HAVING count(distinct(resource_members.entity_id)) = 1"));
        assert!(sql.contains("kinds.kind = 'CollaborationWorkspace'"));
        assert!(sql.contains(r#"'$.\"publicId\"'"#));
        assert!(!sql.contains("{placeholders}"));
    }

    #[test]
    fn workspace_id_accepts_integers_and_rejects_other_text() {
        let parsed = CloudProjectListQuery {
            workspace_id: Some("353932".to_string()),
        }
        .validated()
        .unwrap();
        assert_eq!(parsed, Some(353932));
        assert_eq!(
            CloudProjectListQuery { workspace_id: None }
                .validated()
                .unwrap(),
            None
        );

        let error = CloudProjectListQuery {
            workspace_id: Some("abc".to_string()),
        }
        .validated()
        .unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&error.validation_detail()).unwrap(),
            json!([{
                "type": "int_parsing",
                "loc": ["query", "workspace_id"],
                "msg": "Input should be a valid integer, unable to parse string as an integer",
                "input": "abc",
            }])
        );
    }
}
