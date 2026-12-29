// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Settings view of the authenticated account's archived chats.

use crate::task_store::task_column_index;
use crate::{TasksState, auth::RuntimeAccount, http_compat::FastApiError};
use brz_http_server::Query;
use brz_mysql::{FromMysqlRow, Json, MysqlRow};
use chrono::{DateTime, NaiveDateTime, SecondsFormat};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_backend_persistence::project_projection::PROJECT_COLUMNS;

#[derive(Deserialize, Default)]
#[serde(default)]
struct ArchiveQuery {
    page: Option<String>,
    limit: Option<String>,
    client_origin: Option<String>,
}

fn number(field: &str, raw: Option<&str>, default: i64, errors: &mut Vec<Value>) -> i64 {
    let Some(input) = raw else {
        return default;
    };
    match input.trim().parse::<i64>() {
        Ok(value) if value < 1 => errors.push(json!({
            "type": "greater_than_equal", "loc": ["query",field],
            "msg": "Input should be greater than or equal to 1",
            "input": input, "ctx": {"ge":1}
        })),
        Ok(value) if field == "limit" && value > 200 => errors.push(json!({
            "type": "less_than_equal", "loc": ["query",field],
            "msg": "Input should be less than or equal to 200",
            "input": input, "ctx": {"le":200}
        })),
        Ok(value) => return value,
        Err(_) => errors.push(json!({
            "type": "int_parsing", "loc": ["query",field],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": input
        })),
    }
    default
}

impl ArchiveQuery {
    fn params(&self) -> Result<(i64, i64, &str), FastApiError> {
        let mut errors = Vec::new();
        let page = number("page", self.page.as_deref(), 1, &mut errors);
        let limit = number("limit", self.limit.as_deref(), 100, &mut errors);
        let origin = self.client_origin.as_deref().unwrap_or("frontend");
        if !matches!(origin, "frontend" | "wework") {
            errors.push(json!({
                "type": "string_pattern_mismatch", "loc": ["query","client_origin"],
                "msg": "String should match pattern '^(frontend|wework)$'",
                "input": origin, "ctx": {"pattern":"^(frontend|wework)$"}
            }));
        }
        if !errors.is_empty() {
            return Err(FastApiError::validation(errors));
        }
        Ok(((page - 1).saturating_mul(limit), limit, origin))
    }
}

#[derive(Serialize)]
struct ArchivedList {
    total: i64,
    items: Vec<ArchivedTask>,
}

#[derive(Serialize)]
struct ArchivedTask {
    id: i64,
    title: String,
    status: String,
    task_type: String,
    #[serde(rename = "type")]
    kind: String,
    created_at: String,
    updated_at: String,
    completed_at: Option<String>,
    project_id: i64,
    client_origin: String,
    project_name: Option<String>,
}

#[derive(Deserialize)]
struct Document {
    metadata: Metadata,
    spec: Spec,
    status: Option<Status>,
}
#[derive(Deserialize)]
struct Metadata {
    labels: Option<Labels>,
}
#[derive(Default, Deserialize)]
struct Labels {
    #[serde(rename = "taskType")]
    task_type: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}
#[derive(Deserialize)]
struct Spec {
    title: String,
}
#[derive(Deserialize)]
struct Status {
    status: Option<String>,
    #[serde(rename = "completedAt")]
    completed_at: Option<String>,
}

fn iso(value: NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_micros() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

fn completion(raw: String) -> Result<String, FastApiError> {
    if let Ok(value) = DateTime::parse_from_rfc3339(&raw) {
        let precision = if value.timestamp_subsec_micros() == 0 {
            SecondsFormat::Secs
        } else {
            SecondsFormat::Micros
        };
        return Ok(value.to_rfc3339_opts(precision, true));
    }
    raw.replace(' ', "T")
        .parse::<NaiveDateTime>()
        .map(iso)
        .map_err(|_| FastApiError::internal())
}

fn project(row: MysqlRow) -> Result<ArchivedTask, FastApiError> {
    let column = |name| task_column_index(name).expect("mapped task column");
    let error = |_| FastApiError::internal();
    let document = row
        .get_at::<Json<Document>>(column("json"))
        .map_err(error)?
        .0;
    let labels = document.metadata.labels.unwrap_or_default();
    let (status, completed_at) = document
        .status
        .map(|s| (s.status, s.completed_at))
        .unwrap_or_default();
    Ok(ArchivedTask {
        id: row.get_at(column("id")).map_err(error)?,
        title: document.spec.title,
        status: status.unwrap_or_else(|| "PENDING".into()),
        task_type: labels.task_type.unwrap_or_else(|| "chat".into()),
        kind: labels.kind.unwrap_or_else(|| "online".into()),
        created_at: iso(row.get_at(column("created_at")).map_err(error)?),
        updated_at: iso(row.get_at(column("updated_at")).map_err(error)?),
        completed_at: completed_at.map(completion).transpose()?,
        project_id: row
            .get_at::<Option<i64>>(column("project_id"))
            .map_err(error)?
            .unwrap_or_default(),
        client_origin: row.get_at(column("client_origin")).map_err(error)?,
        project_name: None,
    })
}

#[derive(FromMysqlRow)]
struct Project {
    projects_id: i64,
    projects_name: String,
}

#[brz_http_server::get("/api/tasks/archived", group = tasks)]
async fn get_archived_tasks(
    #[inject(state)] state: &TasksState,
    #[auth] account: RuntimeAccount,
    query: Query<ArchiveQuery>,
) -> Result<ArchivedList, FastApiError> {
    let (skip, limit, origin) = query.params()?;
    let (rows, total) = state
        .task_store
        .list_archived_tasks(i64::from(account.id), origin, skip, limit)
        .await
        .map_err(|_| FastApiError::internal())?;
    let mut items = rows
        .into_iter()
        .map(project)
        .collect::<Result<Vec<_>, _>>()?;
    let mut ids = items
        .iter()
        .map(|item| item.project_id)
        .filter(|id| *id != 0)
        .collect::<Vec<_>>();
    ids.sort_unstable();
    ids.dedup();
    if !ids.is_empty() {
        let ids = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let projects: Vec<Project> = state
            .mysql
            .fetch_all(
                format!("SELECT {PROJECT_COLUMNS} \nFROM projects \nWHERE projects.id IN ({ids})"),
                (),
            )
            .await
            .map_err(|_| FastApiError::internal())?;
        for item in &mut items {
            item.project_name = projects
                .iter()
                .find(|p| p.projects_id == item.project_id)
                .map(|p| p.projects_name.clone());
        }
    }
    Ok(ArchivedList { total, items })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn archived_task_projects_crd_and_preserves_project_id() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let db = MysqlRows::start(|_| {
            vec![
                ("tasks_id", Cell::I64(12)),
                ("tasks_user_id", Cell::I64(7)),
                ("tasks_kind", Cell::Text("Task".into())),
                ("tasks_name", Cell::Text("task".into())),
                ("tasks_namespace", Cell::Text("default".into())),
                (
                    "tasks_json",
                    Cell::Text(
                        json!({
                            "metadata":{"labels":{"taskType":"code"}},"spec":{"title":"Draft"},
                            "status":{"status":"DONE","completedAt":"2026-01-01T12:34:56Z"}
                        })
                        .to_string(),
                    ),
                ),
                ("tasks_is_active", Cell::I8(3)),
                ("tasks_created_at", Cell::DateTime),
                ("tasks_updated_at", Cell::DateTime),
                ("tasks_project_id", Cell::I64(2)),
                ("tasks_client_origin", Cell::Text("frontend".into())),
                ("tasks_is_group_chat", Cell::I8(0)),
            ]
        })
        .await;
        let row = db.mysql.fetch_one("SELECT * FROM tasks", ()).await.unwrap();
        let item = project(row).unwrap();
        assert_eq!(item.title, "Draft");
        assert_eq!(item.status, "DONE");
        assert_eq!(item.kind, "online");
        assert_eq!(item.task_type, "code");
        assert_eq!(item.project_id, 2);
        assert_eq!(item.completed_at.as_deref(), Some("2026-01-01T12:34:56Z"));
    }

    #[test]
    fn static_route_and_pagination_contract() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, methods)| *path == "/api/tasks/archived" && methods & (1 << 1) != 0)
        );
        assert_eq!(
            ArchiveQuery::default().params().unwrap(),
            (0, 100, "frontend")
        );
        let query = ArchiveQuery {
            page: Some("3".into()),
            limit: Some("200".into()),
            client_origin: Some("wework".into()),
        };
        assert_eq!(query.params().unwrap(), (400, 200, "wework"));
        assert!(
            ArchiveQuery {
                limit: Some("201".into()),
                ..query
            }
            .params()
            .is_err()
        );
        assert_eq!(
            serde_json::to_value(ArchivedList {
                total: 0,
                items: vec![]
            })
            .unwrap(),
            json!({"total":0,"items":[]})
        );
    }

    #[test]
    fn completion_preserves_zone_and_microseconds() {
        assert_eq!(
            completion("2025-01-01T10:00:00.123+00:00".into()).unwrap(),
            "2025-01-01T10:00:00.123000Z"
        );
        assert_eq!(
            completion("2025-01-01 10:00:00".into()).unwrap(),
            "2025-01-01T10:00:00"
        );
    }
}
