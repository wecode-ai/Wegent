// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_http_server::Response;

use super::add_task::{add_task_to_project, parse_project_task_create, with_task_project_label};

fn task_row(id: i64, name: &str, updated_at: &str) -> ProjectTaskRow {
    ProjectTaskRow {
        id,
        name: name.to_string(),
        crd: TaskCrd::default(),
        updated_at: NaiveDateTime::parse_from_str(updated_at, "%Y-%m-%d %H:%M:%S").unwrap(),
    }
}

fn task_row_with_crd(id: i64, name: &str, updated_at: &str, crd: TaskCrd) -> ProjectTaskRow {
    ProjectTaskRow {
        id,
        name: name.to_string(),
        crd,
        updated_at: NaiveDateTime::parse_from_str(updated_at, "%Y-%m-%d %H:%M:%S").unwrap(),
    }
}

#[test]
fn include_tasks_parses_pydantic_booleans() {
    let parse = |raw| parse_include_flag(raw, "include_tasks");
    assert!(parse(None).unwrap());
    assert!(parse(Some("true")).unwrap());
    assert!(!parse(Some("False")).unwrap());
    assert!(parse(Some("1")).unwrap());
    assert!(!parse(Some("0")).unwrap());
    assert!(parse(Some("yes")).unwrap());
    assert!(parse(Some("on")).unwrap());
    let error = parse(Some("maybe")).unwrap_err();
    assert_eq!(
        error.status(),
        brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
    );
}

#[test]
fn client_origin_matches_the_source_pattern() {
    assert_eq!(parse_client_origin(None).unwrap(), "frontend");
    assert_eq!(parse_client_origin(Some("wework")).unwrap(), "wework");
    assert!(parse_client_origin(Some("app")).is_err());
}

/// The representative recorded case (`api-projects/74a644ce`, user 3671,
/// `include_tasks=false`) issues exactly this statement: the caller's owned or
/// approved-shared active project rows of the requested origin, ordered by
/// `sort_order`.
#[tokio::test]
async fn query_projects_renders_the_recorded_statement() {
    use crate::sql_test_support::KindQueryCapture;

    let mysql = KindQueryCapture::default();
    let rows = query_projects(&mysql, 3671, "frontend").await.unwrap();
    assert!(rows.is_empty());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    // The owner id binds as an integer, the shared-reader entity id as text,
    // and the origin as text.
    assert_eq!(queries[0].args, 3);
    assert_eq!(queries[0].first_integer, Some(3671));
    let recorded = "SELECT projects.id AS projects_id, projects.user_id AS projects_user_id, \
        projects.name AS projects_name, projects.description AS projects_description, \
        projects.color AS projects_color, projects.client_origin AS projects_client_origin, \
        projects.config AS projects_config, projects.sort_order AS projects_sort_order, \
        projects.is_expanded AS projects_is_expanded, projects.is_active AS projects_is_active, \
        projects.created_at AS projects_created_at, projects.updated_at AS projects_updated_at \
        FROM projects WHERE (projects.user_id = ? OR (EXISTS (SELECT * FROM resource_members \
        WHERE resource_members.resource_type = 'Project' \
        AND resource_members.resource_id = projects.id \
        AND resource_members.entity_type = 'user' AND resource_members.entity_id = ? \
        AND resource_members.status = 'approved'))) AND projects.is_active = true \
        AND projects.client_origin = ? ORDER BY projects.sort_order ASC";
    assert_eq!(
        queries[0].sql,
        recorded.split_whitespace().collect::<Vec<_>>().join(" ")
    );
}

/// `include_tasks=false` counts the caller's projects in one grouped query
/// (`task_store.count_active_tasks_by_project`), and an empty project list
/// issues no count statement (the source's `if not project_owners` guard).
#[tokio::test]
async fn count_active_tasks_by_project_renders_the_grouped_count() {
    use crate::sql_test_support::KindQueryCapture;
    use crate::task_store::count_active_tasks_by_project_read;

    let mysql = KindQueryCapture::default();
    let counts =
        count_active_tasks_by_project_read(&mysql, "tasks", &[(101, 3671)], Some("frontend"))
            .await
            .unwrap();
    assert!(counts.is_empty());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 3);
    let recorded = "SELECT tasks.project_id AS tasks_project_id, \
        count(tasks.id) AS count_1 FROM tasks \
        WHERE tasks.kind = 'Task' AND tasks.is_active = 1 \
        AND coalesce(CASE JSON_EXTRACT(JSON_EXTRACT(tasks.json, '$.\"status\"'), \
        '$.\"status\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(\
        JSON_EXTRACT(tasks.json, '$.\"status\"'), '$.\"status\"')) END, '') != 'DELETE' \
        AND tasks.client_origin = ? \
        AND (tasks.project_id, tasks.user_id) IN ((?, ?)) GROUP BY tasks.project_id";
    assert_eq!(
        queries[0].sql,
        recorded.split_whitespace().collect::<Vec<_>>().join(" ")
    );

    let empty = KindQueryCapture::default();
    assert!(
        count_active_tasks_by_project_read(&empty, "tasks", &[], Some("frontend"))
            .await
            .unwrap()
            .is_empty()
    );
    assert!(empty.queries().is_empty());
}

/// The route's declared response type must be the typed model, which the API
/// adapter converts through its JSON kind. The source declares
/// `response_model=ProjectListResponse`, so FastAPI renders the body with the
/// `application/json` media type; a raw `HttpResponse<Binary>` body only
/// satisfies the binary kind and renders `application/octet-stream`.
#[test]
fn list_projects_declares_the_json_response_model() {
    fn assert_json_route<F>(_route: F)
    where
        F: for<'a> std::ops::AsyncFn(
                &'a Arc<ProjectsState>,
                crate::flexible_auth::SessionOrApiKeyUser,
                Option<String>,
                Option<String>,
                Option<String>,
            ) -> Result<ProjectListResponse, FastApiError>,
    {
    }

    assert_json_route(list_projects);
}

#[test]
fn task_item_uses_the_source_fallbacks() {
    let crd = TaskCrd {
        spec: Some(TaskSpec {
            title: Some("Example Title".to_string()),
            device_id: Some("dev-1".to_string()),
            is_group_chat: Some(true),
            execution: Some(TaskExecution {
                workspace: Some(TaskWorkspace {
                    source: Some(" git ".to_string()),
                    path: Some("  ".to_string()),
                }),
            }),
        }),
        status: Some(TaskStatus { status: None }),
    };
    let row = task_row_with_crd(42, "task-42", "2026-09-02 16:25:00", crd);
    let item = task_item(&row, 2282);
    assert_eq!(item.task_id, 42);
    assert_eq!(item.task_title, "Example Title");
    assert_eq!(item.task_status, "PENDING");
    assert_eq!(item.device_id.as_deref(), Some("dev-1"));
    assert_eq!(item.execution_workspace_source.as_deref(), Some("git"));
    assert!(item.execution_workspace_path.is_none());
    assert!(item.is_group_chat);
    assert_eq!(item.project_id, 2282);
    assert_eq!(item.updated_at, "2026-09-02T16:25:00");
}

#[test]
fn task_title_falls_back_to_name_then_id() {
    let named = task_row(7, "task-7", "2026-01-01 00:00:00");
    assert_eq!(task_item(&named, 1).task_title, "task-7");

    let unnamed = task_row(9, "", "2026-01-01 00:00:00");
    assert_eq!(task_item(&unnamed, 1).task_title, "Task #9");
}

#[test]
fn task_status_reads_the_status_field() {
    let crd = TaskCrd {
        spec: None,
        status: Some(TaskStatus {
            status: Some("COMPLETED".to_string()),
        }),
    };
    let row = task_row_with_crd(1, "n", "2026-01-01 00:00:00", crd);
    assert_eq!(task_item(&row, 1).task_status, "COMPLETED");

    let row2 = task_row(1, "n", "2026-01-01 00:00:00");
    assert_eq!(task_item(&row2, 1).task_status, "PENDING");
}

#[test]
fn datetimes_render_pydantic_style() {
    let parsed = NaiveDateTime::parse_from_str("2026-09-02 16:21:57", "%Y-%m-%d %H:%M:%S").unwrap();
    assert_eq!(pydantic_datetime(parsed), "2026-09-02T16:21:57");
}

#[test]
fn task_crd_decodes_from_json() {
    let crd: TaskCrd = serde_json::from_str(
        r#"{"spec":{"title":"t","device_id":"d","is_group_chat":true,
        "execution":{"workspace":{"source":"git","path":"/foo"}}},
        "status":{"status":"RUNNING"}}"#,
    )
    .unwrap();
    assert_eq!(crd.spec().unwrap().title.as_deref(), Some("t"));
    assert_eq!(crd.spec().unwrap().device_id.as_deref(), Some("d"));
    assert!(crd.spec().unwrap().is_group_chat.unwrap());
    assert_eq!(
        crd.spec()
            .unwrap()
            .execution
            .as_ref()
            .unwrap()
            .workspace
            .as_ref()
            .unwrap()
            .source
            .as_deref(),
        Some("git")
    );
    assert_eq!(crd.status_value(), Some("RUNNING"));
}

#[test]
fn task_crd_ignores_unknown_keys() {
    let crd: TaskCrd = serde_json::from_str(
        r#"{"spec":{"title":"t","unknown":42},"status":{"status":"PENDING"},"extra":1}"#,
    )
    .unwrap();
    assert_eq!(crd.spec().unwrap().title.as_deref(), Some("t"));
    assert_eq!(crd.status_value(), Some("PENDING"));
}

#[test]
fn task_crd_handles_empty_object() {
    let crd: TaskCrd = serde_json::from_str("{}").unwrap();
    assert!(crd.spec().is_none());
    assert!(crd.status_value().is_none());
}

#[test]
fn task_crd_non_object_defaults_to_empty() {
    let crd: TaskCrd = serde_json::from_str("\"some string\"").unwrap();
    assert!(crd.spec().is_none());
    assert!(crd.status_value().is_none());

    let crd: TaskCrd = serde_json::from_str("null").unwrap();
    assert!(crd.spec().is_none());

    let crd: TaskCrd = serde_json::from_str("42").unwrap();
    assert!(crd.spec().is_none());

    let crd: TaskCrd = serde_json::from_str("[1, 2]").unwrap();
    assert!(crd.spec().is_none());
}

#[test]
fn stored_project_config_decodes_and_serializes() {
    let config: StoredProjectConfig = serde_json::from_str(
        r#"{"mode":"workspace","device_id":"d1",
        "execution":{"targetType":"local","deviceId":"d1"}}"#,
    )
    .unwrap();
    let json = serde_json::to_string(&config).unwrap();
    assert!(json.contains("\"mode\":\"workspace\""));
    assert!(json.contains("\"taskSource\":null"));
    assert!(json.contains("\"device_id\":\"d1\""));
    assert!(json.contains("\"execution\""));
    assert!(json.contains("\"targetType\":\"local\""));
    assert!(json.contains("\"team\":null"));
    assert!(json.contains("\"workspace\":null"));
    assert!(json.contains("\"git\":null"));
    assert!(json.contains("\"modelSelection\":null"));
}

#[test]
fn stored_project_config_rejects_unknown_fields() {
    let result: Result<StoredProjectConfig, _> =
        serde_json::from_str(r#"{"mode":"workspace","extra":"x"}"#);
    assert!(result.is_err());
}

/// `ProjectConfig.taskSource` is a declared source field: an automatically
/// created task-group project stores it, so the response must round-trip it
/// instead of rejecting the stored config.
#[test]
fn stored_project_config_keeps_the_task_source() {
    let config: StoredProjectConfig = serde_json::from_str(r#"{"taskSource":"api"}"#).unwrap();
    assert!(matches!(config.task_source, Some(ProjectTaskSource::Api)));
    let json = serde_json::to_string(&config).unwrap();
    assert!(json.contains("\"taskSource\":\"api\""));
    assert!(json.contains("\"mode\":null"));
}

#[test]
fn stored_project_config_preserves_task_source() {
    let config: StoredProjectConfig = serde_json::from_str(r#"{"taskSource":"dingtalk"}"#).unwrap();
    let json = serde_json::to_value(config).unwrap();
    assert_eq!(json["taskSource"], "dingtalk");
    let invalid: Result<StoredProjectConfig, _> = serde_json::from_str(r#"{"taskSource":"other"}"#);
    assert!(invalid.is_err());
}

#[test]
fn stored_project_config_empty_object_serializes_all_nulls() {
    let config: StoredProjectConfig = serde_json::from_str("{}").unwrap();
    let json = serde_json::to_string(&config).unwrap();
    assert!(json.contains("\"mode\":null"));
    assert!(json.contains("\"taskSource\":null"));
    assert!(json.contains("\"device_id\":null"));
    assert!(json.contains("\"execution\":null"));
    assert!(json.contains("\"team\":null"));
    assert!(json.contains("\"workspace\":null"));
    assert!(json.contains("\"git\":null"));
    assert!(json.contains("\"modelSelection\":null"));
}

#[test]
fn git_config_fills_default_branch() {
    let git: ProjectGitConfig = serde_json::from_str(r#"{"url":"http://x.git"}"#).unwrap();
    assert_eq!(git.branch, "main");
    let json = serde_json::to_string(&git).unwrap();
    assert!(json.contains("\"branch\":\"main\""));
}

#[test]
fn team_config_fills_default_namespace() {
    let team: ProjectTeamConfig = serde_json::from_str(r#"{"id":1}"#).unwrap();
    assert_eq!(team.namespace, "default");
}

#[test]
fn model_selection_fills_default_options() {
    let ms: ProjectModelSelection = serde_json::from_str(r#"{"modelName":"gpt-4"}"#).unwrap();
    let json = serde_json::to_string(&ms).unwrap();
    assert!(json.contains("\"options\":{}"));
}

#[tokio::test]
async fn the_public_store_reads_project_tasks_from_the_base_table() {
    use crate::sql_test_support::KindQueryCapture;
    use crate::task_store::{DefaultTaskStore, TaskStore};

    for origin in [None, Some("frontend")] {
        let mysql = KindQueryCapture::default();
        let rows = DefaultTaskStore::new(mysql.clone())
            .list_active_project_tasks(11, 7, origin)
            .await
            .unwrap();
        assert!(rows.is_empty());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].args, 2 + usize::from(origin.is_some()));
        assert_eq!(queries[0].first_integer, Some(11));
        assert!(queries[0].sql.starts_with("SELECT id, user_id, kind"));
        assert!(queries[0].sql.contains("FROM tasks"));
        assert!(queries[0].sql.contains("AND user_id = ?"));
        assert_eq!(
            queries[0].sql.contains("AND client_origin = ?"),
            origin.is_some()
        );
        assert!(queries[0].sql.ends_with("ORDER BY updated_at DESC"));
        assert!(!queries[0].sql.contains('{'));
    }
}

/// `_with_task_project_label(task, None)` drops only
/// `metadata.labels.projectId`, keeping every other key.
#[test]
fn clear_project_label_drops_only_the_project_id_label() {
    let task = serde_json::json!({
        "metadata": {"labels": {"projectId": "2180", "keep": "yes"}, "name": "t"},
        "spec": {"title": "x"}
    });
    assert_eq!(
        clear_project_label(&task),
        serde_json::json!({
            "metadata": {"labels": {"keep": "yes"}, "name": "t"},
            "spec": {"title": "x"}
        })
    );
}

/// The source normalizes each level with `dict(... or {})`, so a task without
/// metadata or labels renders them as empty objects.
#[test]
fn clear_project_label_materializes_missing_metadata_and_labels() {
    assert_eq!(
        clear_project_label(&serde_json::json!({"spec": {}})),
        serde_json::json!({"spec": {}, "metadata": {"labels": {}}})
    );
    assert_eq!(
        clear_project_label(&serde_json::Value::Null),
        serde_json::json!({"metadata": {"labels": {}}})
    );
}

/// The route's declared response type must be the typed model, which the API
/// adapter converts through its JSON kind (`response_model=
/// RemoveTaskFromProjectResponse`), so the 200 body renders as
/// `application/json`.
#[test]
fn remove_task_declares_the_json_response_model() {
    fn assert_json_route<F>(_route: F)
    where
        F: for<'a> std::ops::AsyncFn(
                &'a Arc<ProjectsState>,
                crate::flexible_auth::SessionOrApiKeyUser,
                i64,
                i64,
                Option<String>,
            )
                -> Result<RemoveTaskFromProjectResponse, FastApiError>,
    {
    }

    assert_json_route(remove_task_from_project);
}

/// `_with_task_project_label(task, project_id)` sets only
/// `metadata.labels.projectId` to `str(project_id)`, keeping every other key.
#[test]
fn with_task_project_label_sets_only_the_project_id_label() {
    let task = serde_json::json!({
        "metadata": {"labels": {"keep": "yes"}, "name": "t"},
        "spec": {"title": "x"}
    });
    assert_eq!(
        with_task_project_label(&task, 2498),
        serde_json::json!({
            "metadata": {"labels": {"keep": "yes", "projectId": "2498"}, "name": "t"},
            "spec": {"title": "x"}
        })
    );
}

/// The source normalizes each level with `dict(... or {})`, so a task without
/// metadata or labels renders them as empty objects plus the project label.
#[test]
fn with_task_project_label_materializes_missing_metadata_and_labels() {
    assert_eq!(
        with_task_project_label(&serde_json::json!({"spec": {}}), 7),
        serde_json::json!({"spec": {}, "metadata": {"labels": {"projectId": "7"}}})
    );
    assert_eq!(
        with_task_project_label(&serde_json::Value::Null, 7),
        serde_json::json!({"metadata": {"labels": {"projectId": "7"}}})
    );
}

/// `ProjectTaskCreate` requires an integer `task_id`; pydantic ignores unknown
/// keys, and a missing, non-integer, or non-object body renders a 422.
#[test]
fn project_task_create_requires_an_integer_task_id() {
    assert_eq!(
        parse_project_task_create(&serde_json::json!({"task_id": 21577915845299i64})).unwrap(),
        21577915845299i64
    );
    assert_eq!(
        parse_project_task_create(&serde_json::json!({"task_id": 5, "extra": true})).unwrap(),
        5
    );
    for invalid in [
        serde_json::json!({}),
        serde_json::json!({"task_id": "x"}),
        serde_json::json!({"task_id": null}),
        serde_json::json!([1]),
    ] {
        assert_eq!(
            parse_project_task_create(&invalid).unwrap_err().status(),
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {invalid}"
        );
    }
}

/// The add-task route returns the framework `Response` the adapter renders
/// directly (the source's `status_code=201` with the `application/json` body).
#[test]
fn add_task_declares_the_json_response_model() {
    fn assert_response_route<F>(_route: F)
    where
        F: for<'a> std::ops::AsyncFn(
                &'a Arc<ProjectsState>,
                crate::flexible_auth::SessionOrApiKeyUser,
                i64,
                Option<String>,
                serde_json::Value,
            ) -> Result<Response, FastApiError>,
    {
    }

    assert_response_route(add_task_to_project);
}

/// The route returns the source's explicit `204` empty response, so the
/// handler's declared return type is the framework `Response` the adapter
/// renders directly (a JSON kind would serialize `null` as a body).
#[test]
fn delete_project_declares_the_empty_response() {
    fn assert_response_route<F>(_route: F)
    where
        F: for<'a> std::ops::AsyncFn(
                &'a Arc<ProjectsState>,
                crate::flexible_auth::SessionOrApiKeyUser,
                i64,
                Option<String>,
                Option<String>,
            ) -> Result<Response, FastApiError>,
    {
    }

    assert_response_route(delete_project);
}

/// The clear-project statements keep the recorded SQLAlchemy shapes: the
/// `synchronize_session="fetch"` primary-key select reads only `id`, and the
/// bulk update sets `updated_at` (the column's Python-side `onupdate`) before
/// `project_id=0`; the optional origin predicate binds last.
#[test]
fn clear_project_statements_keep_their_recorded_shapes() {
    use crate::task_store::{clear_project_ids_statement, clear_project_update_statement};

    assert_eq!(
        clear_project_ids_statement("tasks", true),
        "SELECT tasks.id \nFROM tasks \n\
         WHERE tasks.project_id = ? AND tasks.user_id = ? AND tasks.client_origin = ?"
    );
    assert_eq!(
        clear_project_update_statement("tasks", true),
        "UPDATE tasks SET updated_at = ?, project_id=0 \n\
         WHERE tasks.project_id = ? AND tasks.user_id = ? AND tasks.client_origin = ?"
    );
    assert!(!clear_project_ids_statement("tasks", false).contains("client_origin"));
    assert!(!clear_project_update_statement("tasks", false).contains("client_origin"));
}

/// A recording `Mysql` handle that captures write statements and their
/// parameter counts without a database.
#[derive(Clone, Default)]
struct WriteCapture {
    writes: std::sync::Arc<std::sync::Mutex<Vec<(String, usize)>>>,
}

impl WriteCapture {
    fn writes(&self) -> Vec<(String, usize)> {
        self.writes.lock().unwrap().clone()
    }
}

impl brz_mysql::Mysql for WriteCapture {
    type Transaction = brz_mysql::MysqlTransactionService;

    fn with_route<R: brz_mysql::MysqlRouting + 'static>(&self, _: R) -> brz_mysql::MysqlService {
        panic!("plain queries must reuse the configured service")
    }

    fn route<K: brz_mysql::MysqlRouteKey>(&self, _key: K) -> Self {
        panic!("these writes carry no routing key")
    }

    async fn execute<S, A>(&self, sql: S, args: A) -> MysqlResult<brz_mysql::MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: brz_mysql::MysqlArgs + Send,
    {
        self.writes.lock().unwrap().push((
            sql.as_ref()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            args.len(),
        ));
        Ok(brz_mysql::MysqlExecution {
            rows_affected: 0,
            last_insert_id: 0,
        })
    }

    async fn fetch_optional<S, A, T>(&self, _: S, _: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: brz_mysql::MysqlArgs + Send,
        T: brz_mysql::FromMysqlRow + Send,
    {
        panic!("unexpected fetch_optional")
    }

    async fn fetch_all<S, A, T>(&self, _: S, _: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: brz_mysql::MysqlArgs + Send,
        T: brz_mysql::FromMysqlRow + Send,
    {
        panic!("unexpected fetch_all")
    }

    async fn fetch_one<S, A, T>(&self, _: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: brz_mysql::MysqlArgs + Send,
        T: brz_mysql::FromMysqlRow + Send,
    {
        panic!("unexpected fetch_one")
    }

    fn fetch<'a, S, A, T>(
        &'a self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
    where
        S: AsRef<str> + Send + 'a,
        A: brz_mysql::MysqlArgs + Send + 'a,
        T: brz_mysql::FromMysqlRow + Send + 'a,
    {
        futures_util::stream::once(async { panic!("unexpected streaming query") })
    }

    async fn with_transaction<T, F>(&self, _: F) -> MysqlResult<T>
    where
        T: Send,
        F: for<'a> AsyncFnOnce(&'a mut Self::Transaction) -> MysqlResult<T> + Send,
    {
        panic!("unexpected transaction")
    }
}

/// The single-table store detaches the project's tasks with one bulk update,
/// binding `updated_at` first, then the project id, the owner, and the
/// optional origin.
#[tokio::test]
async fn the_public_store_clears_the_project_with_one_update() {
    use crate::task_store::{DefaultTaskStore, TaskStore};

    for origin in [None, Some("frontend")] {
        let mysql = WriteCapture::default();
        let updated = DefaultTaskStore::new(mysql.clone())
            .clear_project_for_owned_tasks(11, 7, origin)
            .await
            .unwrap();
        assert_eq!(updated, 0);
        let writes = mysql.writes();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].1, 3 + usize::from(origin.is_some()));
        assert!(
            writes[0]
                .0
                .starts_with("UPDATE tasks SET updated_at = ?, project_id=0"),
            "{}",
            writes[0].0
        );
        assert!(
            writes[0]
                .0
                .contains("WHERE tasks.project_id = ? AND tasks.user_id = ?")
        );
        assert_eq!(
            writes[0].0.contains("AND tasks.client_origin = ?"),
            origin.is_some()
        );
        assert!(!writes[0].0.contains('{'));
    }
}

/// `GET /api/projects/{project_id}/tasks` declares `response_model`
/// as a union, so the handler returns the typed model (rendered
/// as `application/json`).
#[test]
fn list_project_tasks_declares_the_json_response_model() {
    fn assert_json_route<F>(_route: F)
    where
        F: for<'a> std::ops::AsyncFn(
                &'a Arc<ProjectsState>,
                crate::flexible_auth::SessionOrApiKeyUser,
                i64,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Vec<String>,
                Option<String>,
            ) -> Result<ProjectTasksResponse, FastApiError>,
    {
    }

    assert_json_route(list_project_tasks);
}

#[tokio::test]
async fn task_page_database_failure_uses_the_application_exception_response() {
    use crate::auth::UserRow;
    use crate::flexible_auth::SessionOrApiKeyUser;
    use crate::sql_test_support::mysql_pool_server::capture_queries_until;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    use crate::task_store::DefaultTaskStore;
    use brz_mysql::MysqlService;

    let projects = MysqlRows::start(|_| {
        vec![
            ("projects_id", Cell::I64(8)),
            ("projects_user_id", Cell::I64(4)),
            ("projects_name", Cell::Text("example".into())),
            ("projects_description", Cell::Null),
            ("projects_color", Cell::Null),
            ("projects_client_origin", Cell::Text("frontend".into())),
            ("projects_config", Cell::Null),
            ("projects_sort_order", Cell::I64(0)),
            ("projects_is_expanded", Cell::I8(1)),
            ("projects_created_at", Cell::DateTime),
            ("projects_updated_at", Cell::DateTime),
        ]
    })
    .await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("mysql://test:test@{}/test", listener.local_addr().unwrap());
    let (stop, done) = tokio::sync::oneshot::channel();
    let failing_tasks = tokio::spawn(capture_queries_until(listener, done));
    let state = Arc::new(ProjectsState {
        mysql: projects.mysql.clone(),
        task_store: Arc::new(DefaultTaskStore::new(
            MysqlService::connect_lazy(&url).unwrap(),
        )),
    });
    let user = SessionOrApiKeyUser(UserRow {
        id: 4,
        user_name: "reader".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: Json(brz_json::OpaqueJson::from(serde_json::json!([]))),
        is_active: 1,
        role: "user".into(),
        auth_source: String::new(),
        preferences: String::new(),
        created_at: Default::default(),
        updated_at: Default::default(),
    });

    let error = list_project_tasks(
        &state,
        user,
        8,
        None,
        None,
        None,
        None,
        Some("false".into()),
        None,
        None,
        Vec::new(),
        None,
    )
    .await
    .expect_err("the task query failed");
    stop.send(()).unwrap();
    let queries = failing_tasks.await.unwrap();
    assert_eq!(queries.len(), 1);
    assert!(queries[0].contains("FROM tasks"));
    assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        error.body_json(),
        serde_json::json!({
            "error_code": 500, "detail": "Internal server error"
        })
    );
}

fn summary(
    id: i64,
    created_at: &str,
    title: Option<serde_json::Value>,
    status: Option<serde_json::Value>,
) -> ProjectTaskSummary {
    ProjectTaskSummary {
        id,
        name: format!("task-{id}"),
        project_id: 2773,
        created_at: NaiveDateTime::parse_from_str(created_at, "%Y-%m-%d %H:%M:%S").unwrap(),
        updated_at: NaiveDateTime::parse_from_str(created_at, "%Y-%m-%d %H:%M:%S").unwrap(),
        title,
        device_id: None,
        is_group_chat: None,
        workspace_source: None,
        workspace_path: None,
        status,
        pending_cleanup: false,
    }
}

/// The cursor is the URL-safe, unpadded base64 of the compact
/// `{"created_at": <isoformat>, "id": <task id>}` payload; decoding validates
/// the exact key set, canonical timestamp, and positive int id.
#[test]
fn task_cursor_round_trips_the_source_payload() {
    let task = summary(
        246840360587208,
        "2026-10-20 19:07:25",
        None,
        Some(serde_json::json!("COMPLETED")),
    );
    let cursor = encode_task_cursor(&task);
    assert_eq!(
        cursor,
        "eyJjcmVhdGVkX2F0IjoiMjAyNi0xMC0yMFQxOTowNzoyNSIsImlkIjoyNDY4NDAzNjA1ODcyMDh9"
    );
    let (created_at, id) = decode_task_cursor(&cursor).unwrap();
    assert_eq!(created_at, task.created_at);
    assert_eq!(id, task.id);

    for invalid in [
        "not-base64!",
        // `{"created_at": "2026-10-20 19:07:25", "id": 1}`: non-canonical
        // timestamp separator.
        "eyJjcmVhdGVkX2F0IjoiMjAyNi0xMC0yMCAxOTowNzoyNSIsImlkIjoxfQ",
        // `{"created_at": "2026-10-20T19:07:25", "id": 1, "extra": 1}`
        "eyJjcmVhdGVkX2F0IjoiMjAyNi0xMC0yMFQxOTowNzoyNSIsImlkIjoxLCJleHRyYSI6MX0",
        // `{"created_at": "2026-10-20T19:07:25", "id": 0}`
        "eyJjcmVhdGVkX2F0IjoiMjAyNi0xMC0yMFQxOTowNzoyNSIsImlkIjowfQ",
    ] {
        let error = decode_task_cursor(invalid).unwrap_err();
        assert_eq!(error.status(), brz_http_server::StatusCode::BAD_REQUEST);
    }
}

/// The summary projection reads `status.status`, the
/// `spec.title or name or "Task #{id}"` fallback chain, and a false
/// `is_group_chat` default.
#[test]
fn summary_task_item_uses_the_source_fallbacks() {
    let task = summary(
        42,
        "2026-11-26 18:57:34",
        Some(serde_json::json!("dingtalk: title")),
        Some(serde_json::json!("COMPLETED")),
    );
    let item = summary_task_item(&task, 3092);
    assert_eq!(item.task_id, 42);
    assert_eq!(item.task_title, "dingtalk: title");
    assert_eq!(item.task_status, "COMPLETED");
    assert!(item.device_id.is_none());
    assert!(!item.is_group_chat);
    assert_eq!(item.project_id, 3092);
    assert_eq!(item.updated_at, "2026-11-26T18:57:34");

    // Empty JSON title falls back to the row name; JSON null status and a
    // falsy `is_group_chat` use the source defaults.
    let fallback = summary(
        7,
        "2026-01-01 00:00:00",
        Some(serde_json::json!("")),
        Some(serde_json::json!(null)),
    );
    let item = summary_task_item(&fallback, 1);
    assert_eq!(item.task_title, "task-7");
    assert_eq!(item.task_status, "PENDING");

    let unnamed = ProjectTaskSummary {
        name: String::new(),
        ..summary(9, "2026-01-01 00:00:00", None, None)
    };
    assert_eq!(summary_task_item(&unnamed, 1).task_title, "Task #9");
}

/// The readable-project lookup mirrors `readable_projects_query(...).filter(id)`:
/// the owner or an approved shared reader, `is_active`, the origin, and the id.
/// The Source driver renders this as a text statement with inlined literals.
#[tokio::test]
async fn readable_project_query_renders_the_recorded_statement() {
    use crate::sql_test_support::KindQueryCapture;

    let mysql = KindQueryCapture::default();
    let project = query_readable_project(&mysql, 2773, 1796, "frontend")
        .await
        .unwrap();
    assert!(project.is_none());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 0);
    let recorded = "SELECT projects.id AS projects_id, projects.user_id AS projects_user_id, \
        projects.name AS projects_name, projects.description AS projects_description, \
        projects.color AS projects_color, projects.client_origin AS projects_client_origin, \
        projects.config AS projects_config, projects.sort_order AS projects_sort_order, \
        projects.is_expanded AS projects_is_expanded, projects.is_active AS projects_is_active, \
        projects.created_at AS projects_created_at, projects.updated_at AS projects_updated_at \
        FROM projects WHERE (projects.user_id = 1796 OR (EXISTS (SELECT * FROM resource_members \
        WHERE resource_members.resource_type = 'Project' \
        AND resource_members.resource_id = projects.id \
        AND resource_members.entity_type = 'user' AND resource_members.entity_id = '1796' \
        AND resource_members.status = 'approved'))) AND projects.is_active = true \
        AND projects.client_origin = 'frontend' AND projects.id = 2773 LIMIT 1";
    assert_eq!(
        queries[0].sql,
        recorded.split_whitespace().collect::<Vec<_>>().join(" ")
    );
}

/// Page/limit/cursor/title validation follows the source `Query` bounds.
#[test]
fn list_project_tasks_params_validate_query_bounds() {
    let params = ListProjectTasksParams::parse(
        None,
        Some("50".to_string()),
        None,
        None,
        Some("false".to_string()),
        Some("true".to_string()),
        None,
    )
    .unwrap();
    assert_eq!(params.page, 1);
    assert_eq!(params.limit, 50);
    assert!(!params.include_total);
    assert!(params.include_pending_cleanup);
    assert_eq!(params.client_origin, "frontend");

    assert!(
        ListProjectTasksParams::parse(Some("0".to_string()), None, None, None, None, None, None)
            .is_err()
    );
    assert!(
        ListProjectTasksParams::parse(None, Some("101".to_string()), None, None, None, None, None)
            .is_err()
    );
    assert!(
        ListProjectTasksParams::parse(None, None, Some("x".repeat(513)), None, None, None, None)
            .is_err()
    );
    assert!(
        ListProjectTasksParams::parse(None, None, None, Some(String::new()), None, None, None)
            .is_err()
    );
}
