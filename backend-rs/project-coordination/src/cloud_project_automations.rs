// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project automation rules: authorization, mutation and current execution state.
mod dispatch;
pub mod feedback_handoff;
mod input;
mod mutation;
mod project_team;
mod routing;
pub mod schedule;
mod triggers;
mod write;

use crate::auth::SessionUser;
use crate::board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess, has_permission};
use crate::cloud_projects::cloud_project_not_found;
use crate::http_compat::FastApiError;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult, MysqlRow, RequestMysql};
use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;

type ApiResult<T> = Result<T, FastApiError>;

const RULE_COLUMNS: &str = "id, cloud_project_id, title, description, assignee_agent_id, updated_by_user_id, status, due_at, version, created_at, updated_at, deleted_at, metadata";
#[derive(Debug)]
struct Rule {
    id: String,
    project_id: String,
    title: String,
    description: String,
    agent_id: String,
    updated_by: Option<i32>,
    enabled: bool,
    due_at: Option<NaiveDateTime>,
    version: i64,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
    deleted_at: Option<NaiveDateTime>,
    metadata: Value,
}

impl Rule {
    fn from_row(row: MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            id: row.get_required("id")?,
            project_id: row.get_required("cloud_project_id")?,
            title: row.get("title")?.unwrap_or_default(),
            description: row.get("description")?.unwrap_or_default(),
            agent_id: row.get("assignee_agent_id")?.unwrap_or_default(),
            updated_by: row.get("updated_by_user_id")?,
            enabled: row.get_required::<String>("status")? == "enabled",
            due_at: row.get("due_at")?,
            version: row.get_required("version")?,
            created_at: row.get_required("created_at")?,
            updated_at: row.get_required("updated_at")?,
            deleted_at: row.get("deleted_at")?,
            metadata: row
                .get::<Json<Value>>("metadata")?
                .map(|j| j.0)
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({})),
        })
    }
}

// Automation routes receive a string path. The permission service hides
// non-decimal IDs like any other inaccessible project.
fn parse_project_id(raw: &str) -> ApiResult<i64> {
    raw.parse::<i64>()
        .ok()
        .filter(|id| id.to_string() == raw)
        .filter(|id| *id >= 0)
        .ok_or_else(cloud_project_not_found)
}

async fn require_role(
    mysql: &impl Mysql,
    project: i64,
    actor: i32,
    role: &str,
) -> ApiResult<ProjectAccess> {
    let repository = BoardSnapshotRepository::new(mysql);
    let access = repository
        .require_cloud_project_role(project, actor)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    if !has_permission(&access.role, role) {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(access)
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/automations", group = project_coordination)]
async fn list_automations(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] current_user: SessionUser,
) -> ApiResult<Vec<ProjectAutomationView>> {
    automations(&mysql, parse_project_id(project_id)?, current_user.0.id).await
}

async fn automations(
    mysql: &impl Mysql,
    project_id: i64,
    user_id: i32,
) -> ApiResult<Vec<ProjectAutomationView>> {
    require_role(mysql, project_id, user_id, "Viewer").await?;
    let sql = format!(
        "SELECT {RULE_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.cloud_project_id = '{project_id}' \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
             ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('automation_rule') \
         ORDER BY loop_items.updated_at DESC"
    );
    let rows: Vec<MysqlRow> = mysql.fetch_all(sql, ()).await.map_err(internal_error)?;
    let rules = rows
        .into_iter()
        .map(Rule::from_row)
        .collect::<MysqlResult<Vec<_>>>()
        .map_err(internal_error)?;
    if rules.is_empty() {
        return Ok(Vec::new());
    }
    let ids = rules
        .iter()
        .map(|rule| literal(&rule.id))
        .collect::<Vec<_>>()
        .join(",");
    // Apply the per-rule limit before hiding workflow children, as the Source does.
    let sql = format!(
        "SELECT parent_id,status,workflow_parent FROM (SELECT parent_id,status, \
        JSON_EXTRACT(metadata,'$.workflow_parent_run_id') AS workflow_parent, \
        ROW_NUMBER() OVER(PARTITION BY parent_id ORDER BY created_at DESC) AS run_position \
        FROM loop_items WHERE resource_type='automation_run' AND parent_id IN ({ids})) ranked \
        WHERE run_position<=20 ORDER BY parent_id,run_position"
    );
    let runs: Vec<Run> = mysql.fetch_all(sql, ()).await.map_err(internal_error)?;
    let mut recent = std::collections::HashMap::<String, Vec<Run>>::new();
    for run in runs {
        recent.entry(run.parent_id.clone()).or_default().push(run);
    }
    rules
        .into_iter()
        .map(|rule| {
            let history = recent.remove(&rule.id).unwrap_or_default();
            rule_view(rule, history)
        })
        .collect()
}

#[derive(Debug, FromMysqlRow)]
struct Run {
    parent_id: String,
    status: String,
    workflow_parent: Option<Json<Value>>,
}

fn recent_runs(id: &str) -> String {
    format!(
        "SELECT parent_id,status,JSON_EXTRACT(metadata,'$.workflow_parent_run_id') AS workflow_parent \
        FROM loop_items WHERE parent_id={} AND resource_type='automation_run' ORDER BY created_at DESC LIMIT 20",
        literal(id)
    )
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectAutomationView {
    id: String,
    project_id: String,
    name: String,
    prompt: String,
    trigger_type: String,
    event_type: Option<String>,
    event_config: Value,
    cron_expression: Option<String>,
    timezone: String,
    workday_only: bool,
    runner_selection: Value,
    execution_device_id: Option<String>,
    target_kind: String,
    target_id: String,
    target_name: String,
    enabled: bool,
    next_run_at: Option<String>,
    last_run_at: Option<String>,
    last_run_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_feedback_handoff_status: Option<String>,
    version: i64,
    created_at: String,
    updated_at: String,
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}
fn rule_view(row: Rule, recent: Vec<Run>) -> ApiResult<ProjectAutomationView> {
    let last_run_status = recent
        .into_iter()
        .find(|run| {
            run.workflow_parent
                .as_ref()
                .is_none_or(|j| text(&j.0).is_none())
        })
        .map(|run| run.status);
    let metadata = row.metadata;
    let target = &metadata["dispatch_target"];
    let field = |key: &str| {
        target
            .get(key)
            .map(wegent_python_compat::json_compat::python_str)
            .ok_or_else(FastApiError::internal)
    };
    Ok(ProjectAutomationView {
        id: row.id,
        project_id: row.project_id,
        name: row.title,
        prompt: row.description,
        trigger_type: text(&metadata["trigger_type"])
            .unwrap_or("schedule")
            .to_owned(),
        event_type: text(&metadata["event_type"]).map(str::to_owned),
        last_feedback_handoff_status: text(&metadata["last_feedback_handoff_status"])
            .map(str::to_owned),
        event_config: metadata
            .get("event_config")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
        cron_expression: text(&metadata["cron_expression"]).map(str::to_owned),
        timezone: text(&metadata["timezone"])
            .unwrap_or("Asia/Shanghai")
            .to_owned(),
        workday_only: metadata["workday_only"].as_bool().unwrap_or(false),
        runner_selection: input::selection_view(&target["runner_selection"]),
        execution_device_id: text(&target["execution_device_id"]).map(str::to_owned),
        target_kind: field("kind")?,
        target_id: field("id")?,
        target_name: field("name")?,
        enabled: row.enabled,
        next_run_at: row
            .due_at
            .filter(|v| !datetime_is_unset(*v))
            .map(utc_datetime),
        last_run_at: text(&metadata["last_run_at"])
            .and_then(parse_iso_datetime)
            .map(utc_datetime),
        last_run_status,
        version: row.version,
        created_at: shifted_datetime(row.created_at, 8),
        updated_at: shifted_datetime(row.updated_at, 8),
    })
}

fn invalid(reason: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, reason)
}

/// `loop_datetime_value_is_unset`: NULL or the 1970-01-01 sentinels.
fn datetime_is_unset(value: NaiveDateTime) -> bool {
    matches!(value.and_utc().timestamp(), 0 | 1) && value.and_utc().timestamp_subsec_nanos() == 0
}

/// `datetime.fromisoformat` for a metadata `last_run_at` string; only the
/// naive/aware forms the source writes are parsed.
fn parse_iso_datetime(value: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
        .ok()
        .or_else(|| {
            chrono::DateTime::parse_from_rfc3339(value)
                .ok()
                .map(|value| value.naive_utc())
        })
}

/// `_utc_aware(value)` with the default UTC naive timezone, rendered like
/// pydantic: RFC 3339 with the `Z` suffix (microseconds only when nonzero).
fn utc_datetime(value: NaiveDateTime) -> String {
    let base = value.and_utc().format("%Y-%m-%dT%H:%M:%S").to_string();
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        format!("{base}Z")
    } else {
        format!("{base}.{:06}Z", value.and_utc().timestamp_subsec_micros())
    }
}

/// `_utc_aware(value, MYSQL_SESSION_TIMEZONE)`: interpret the naive database
/// datetime as UTC+8, convert to UTC, and render with the `Z` suffix.
fn shifted_datetime(value: NaiveDateTime, offset_hours: i32) -> String {
    use chrono::TimeZone as _;
    let shifted = chrono::FixedOffset::east_opt(offset_hours * 3600)
        .expect("valid fixed offset")
        .from_local_datetime(&value)
        .single()
        .expect("database datetime is representable")
        .with_timezone(&chrono::Utc);
    utc_datetime(shifted.naive_utc())
}

/// Dependency failures mapped to the source 500 response.
fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "cloud-projects automations dependency failure");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inaccessible_project_keys_are_not_path_validation_errors() {
        for raw in ["+2", "invalid", "-1"] {
            assert_eq!(
                parse_project_id(raw).unwrap_err().status(),
                StatusCode::NOT_FOUND
            );
        }
    }

    #[tokio::test]
    async fn missing_access_stops_before_listing_rules() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let result = automations(&mysql, 42, 7).await;
        assert!(result.is_err());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].sql.contains("resource_members"));
        assert!(!queries[0].sql.contains("automation_rule"));
    }

    #[test]
    fn unset_datetimes_are_detected() {
        assert!(datetime_is_unset(
            NaiveDateTime::parse_from_str("1970-01-01 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap()
        ));
        assert!(datetime_is_unset(
            NaiveDateTime::parse_from_str("1970-01-01 00:00:01", "%Y-%m-%d %H:%M:%S").unwrap()
        ));
        assert!(!datetime_is_unset(
            chrono::DateTime::from_timestamp(1, 1_000)
                .unwrap()
                .naive_utc()
        ));
        assert!(!datetime_is_unset(
            NaiveDateTime::parse_from_str("2026-09-11 08:49:35", "%Y-%m-%d %H:%M:%S").unwrap()
        ));
    }

    #[test]
    fn utc_datetime_renders_pydantic_shape() {
        let whole =
            NaiveDateTime::parse_from_str("2026-09-11 08:49:35", "%Y-%m-%d %H:%M:%S").unwrap();
        assert_eq!(utc_datetime(whole), "2026-09-11T08:49:35Z");
        let micros =
            NaiveDateTime::parse_from_str("2026-09-11 08:49:35.123", "%Y-%m-%d %H:%M:%S%.f")
                .unwrap();
        assert_eq!(utc_datetime(micros), "2026-09-11T08:49:35.123000Z");
    }

    #[test]
    fn shifted_datetime_converts_plus_eight_to_utc() {
        let value =
            NaiveDateTime::parse_from_str("2026-09-11 16:49:35", "%Y-%m-%d %H:%M:%S").unwrap();
        assert_eq!(shifted_datetime(value, 8), "2026-09-11T08:49:35Z");
    }

    #[test]
    fn iso_datetime_parses_naive_and_aware() {
        let naive = parse_iso_datetime("2026-09-11T08:49:35").unwrap();
        assert_eq!(
            naive.format("%Y-%m-%d %H:%M:%S").to_string(),
            "2026-09-11 08:49:35"
        );
        let aware = parse_iso_datetime("2026-09-11T08:49:35+00:00").unwrap();
        assert_eq!(
            aware.format("%Y-%m-%d %H:%M:%S").to_string(),
            "2026-09-11 08:49:35"
        );
        assert!(parse_iso_datetime("not a date").is_none());
    }

    #[test]
    fn views_use_dispatch_targets_and_ignore_child_runs() {
        let at = NaiveDateTime::parse_from_str("2026-09-11 16:49:35", "%Y-%m-%d %H:%M:%S").unwrap();
        let rule = Rule {
            id: "7".into(),
            project_id: "8".into(),
            title: "rule".into(),
            description: "do work".into(),
            agent_id: String::new(),
            updated_by: Some(9),
            enabled: true,
            due_at: None,
            version: 1,
            created_at: at,
            updated_at: at,
            deleted_at: None,
            metadata: json!({"dispatch_target":{"kind":"agent","id":3,"name":"Bot"},"trigger_type":"event","event_type":"task.created"}),
        };
        let runs = vec![
            Run {
                status: "failed".into(),
                parent_id: "7".into(),
                workflow_parent: Some(Json(json!("6"))),
            },
            Run {
                status: "succeeded".into(),
                parent_id: "7".into(),
                workflow_parent: None,
            },
        ];
        let value = serde_json::to_value(rule_view(rule, runs).unwrap()).unwrap();
        assert_eq!(value["triggerType"], "event");
        assert_eq!(value["projectId"], "8");
        assert_eq!(value["targetKind"], "agent");
        assert_eq!(value["targetId"], "3");
        assert_eq!(value["targetName"], "Bot");
        assert_eq!(value["eventConfig"], json!({}));
        assert_eq!(value["lastRunStatus"], "succeeded");
        assert!(value.get("assignmentMode").is_none());
        assert_eq!(value["createdAt"], "2026-09-11T08:49:35Z");
    }
}
