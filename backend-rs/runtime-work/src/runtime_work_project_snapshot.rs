// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Point lifecycle read for an authorized, bound project conversation.

use brz_http_server::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::{
    CallFailure, ProjectScope, RuntimeRequestServices, RuntimeWorkState, call_owned_runtime,
    resolve_project_transcript,
};

pub(crate) const PROJECT_TASK_SNAPSHOT_METHOD: &str = "runtime.tasks.project_snapshot";
const READ_TIMEOUT_SECONDS: i64 = 30;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotRequest {
    device_id: String,
    task_id: String,
    project_session: ScopeRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScopeRequest {
    project_id: String,
    issue_id: String,
}

#[brz_http_server::post("/api/runtime-work/project-task-snapshot")]
#[tracing::instrument(skip_all)]
async fn project_task_snapshot(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let request = SnapshotRequest::parse(body)?;
    let route = resolve_project_transcript(
        &state.devices.mysql,
        i64::from(user.id),
        request.device_id.trim(),
        request.task_id.trim(),
        &ProjectScope {
            project_id: request.project_session.project_id.trim(),
            issue_id: request.project_session.issue_id.trim(),
        },
    )
    .await?;
    let services = RuntimeRequestServices {
        auth: &state.auth,
        mysql: &state.devices.mysql,
        transport: state.devices.as_ref().into(),
        proxy: state.proxy.as_ref(),
    };
    let result = call_owned_runtime(
        &services,
        route.owner_user_id,
        &route.device_id,
        PROJECT_TASK_SNAPSHOT_METHOD,
        json!({"taskId": route.task_id}),
        READ_TIMEOUT_SECONDS,
        true,
        None,
    )
    .await
    .map_err(|error| match error {
        CallFailure::Rpc(error) => {
            tracing::warn!(code = %error.code, "project task snapshot RPC failed");
            runtime_snapshot_error()
        }
        CallFailure::Internal => FastApiError::unhandled(),
    })?;
    snapshot_response(result, &route.task_id)
}

impl SnapshotRequest {
    fn parse(body: Value) -> Result<Self, FastApiError> {
        let invalid_request = || {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "deviceId, taskId and a projectSession with projectId and issueId are required",
            )
        };
        let request: Self = serde_json::from_value(body).map_err(|_| invalid_request())?;
        if [
            &request.device_id,
            &request.task_id,
            &request.project_session.project_id,
            &request.project_session.issue_id,
        ]
        .into_iter()
        .any(|id| id.trim().is_empty())
            || !request
                .project_session
                .project_id
                .trim()
                .parse::<i64>()
                .is_ok_and(|id| id > 0)
        {
            return Err(invalid_request());
        }
        Ok(request)
    }
}

fn runtime_snapshot_error() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        "Runtime project task snapshot unavailable",
    )
}

fn snapshot_response(result: Value, expected_task_id: &str) -> Result<Value, FastApiError> {
    if result["success"] != true {
        return Err(runtime_snapshot_error());
    }
    let task = match result.get("task") {
        Some(Value::Null) => Value::Null,
        Some(Value::Object(task))
            if task.get("taskId").and_then(Value::as_str) == Some(expected_task_id) =>
        {
            let mut projection = Map::from_iter([("taskId".to_owned(), json!(expected_task_id))]);
            project_fields(task, &mut projection, TASK_FIELDS)?;
            if let Some(state) = task.get("executionState") {
                projection.insert("executionState".into(), execution_state(state)?);
            }
            Value::Object(projection)
        }
        _ => return Err(runtime_snapshot_error()),
    };
    Ok(json!({"task": task}))
}

fn execution_state(value: &Value) -> Result<Value, FastApiError> {
    let state = value.as_object().ok_or_else(runtime_snapshot_error)?;
    if !state
        .get("revision")
        .and_then(Value::as_str)
        .is_some_and(|revision| {
            !revision.is_empty()
                && revision.bytes().all(|byte| byte.is_ascii_digit())
                && revision.parse::<u64>().is_ok()
        })
        || !matches!(
            state.get("phase").and_then(Value::as_str),
            Some(
                "queued"
                    | "starting"
                    | "running"
                    | "continuing"
                    | "recovering"
                    | "stopping"
                    | "idle"
            )
        )
        || !["turnId", "latestTurnId", "outcome"]
            .iter()
            .all(|key| state.contains_key(*key))
    {
        return Err(runtime_snapshot_error());
    }
    let mut projection = Map::new();
    project_fields(state, &mut projection, EXECUTION_FIELDS)?;
    Ok(Value::Object(projection))
}

fn project_fields(
    source: &Map<String, Value>,
    projection: &mut Map<String, Value>,
    fields: &[SnapshotField],
) -> Result<(), FastApiError> {
    for (key, accepts) in fields {
        if let Some(value) = source.get(*key) {
            if !accepts(value) && !value.is_null() {
                return Err(runtime_snapshot_error());
            }
            projection.insert((*key).into(), value.clone());
        }
    }
    Ok(())
}

fn timestamp(value: &Value) -> bool {
    value.is_number() || value.is_string()
}

type SnapshotField = (&'static str, fn(&Value) -> bool);

const TASK_FIELDS: &[SnapshotField] = &[
    ("snapshotRevision", Value::is_string),
    ("updatedAt", timestamp),
    ("completedAt", timestamp),
    ("running", Value::is_boolean),
    ("continuable", Value::is_boolean),
    ("threadStatus", Value::is_string),
    ("turnStatus", Value::is_string),
    ("status", Value::is_string),
    ("queuePosition", Value::is_u64),
    ("goalStatus", Value::is_string),
    ("goalExecutionStatus", Value::is_string),
    ("interactionStatus", Value::is_string),
    ("supervisorCompletionPending", Value::is_boolean),
    ("lastTurnId", Value::is_string),
];

const EXECUTION_FIELDS: &[SnapshotField] = &[
    ("epoch", Value::is_string),
    ("revision", Value::is_string),
    ("phase", Value::is_string),
    ("turnId", Value::is_string),
    ("latestTurnId", Value::is_string),
    ("outcome", Value::is_string),
    ("executionOutcome", Value::is_string),
    ("continuation", Value::is_boolean),
    ("startedAt", Value::is_i64),
    ("completedAt", Value::is_i64),
    ("durationMs", Value::is_i64),
];

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Column};

    #[test]
    fn requires_exact_project_scope_and_does_not_accept_an_owner_or_client_snapshot() {
        let request = json!({
            "deviceId": "submitted-device",
            "taskId": "submitted-task",
            "projectSession": {"projectId": "9", "issueId": "issue"}
        });
        assert!(SnapshotRequest::parse(request.clone()).is_ok());
        let mut request_with_owner = request.clone();
        request_with_owner["ownerUserId"] = json!(123);
        assert!(SnapshotRequest::parse(request_with_owner).is_err());
        let mut request_with_snapshot = request.clone();
        request_with_snapshot["task"] = json!({"status": "running"});
        assert!(SnapshotRequest::parse(request_with_snapshot).is_err());
        let mut request_without_issue = request;
        request_without_issue["projectSession"]["issueId"] = json!(" ");
        assert!(SnapshotRequest::parse(request_without_issue).is_err());
    }

    #[test]
    fn returns_only_lifecycle_fields_for_the_authorized_canonical_task() {
        let result = json!({"success": true, "deviceId": "owner-device", "task": {
            "taskId": "canonical", "goalStatus": null, "title": "private",
            "workspacePath": "/private", "runtimeHandle": {"token": "private"},
            "executionState": {
                "phase": "idle", "revision": "123", "turnId": null,
                "latestTurnId": "turn", "outcome": "succeeded", "error": "private"
            }
        }});
        assert!(snapshot_response(result.clone(), "submitted-alias").is_err());
        assert_eq!(
            snapshot_response(result, "canonical").unwrap(),
            json!({"task": {
                "taskId": "canonical", "goalStatus": null,
                "executionState": {
                    "phase": "idle", "revision": "123", "turnId": null,
                    "latestTurnId": "turn", "outcome": "succeeded"
                }
            }})
        );
        assert_eq!(
            snapshot_response(json!({"success": true, "task": null}), "canonical").unwrap(),
            json!({"task": null})
        );
        assert!(
            snapshot_response(
                json!({"success": true, "task": {
                    "taskId": "canonical",
                    "executionState": {"phase": "idle", "revision": "123"}
                }}),
                "canonical",
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn project_snapshot_authority_requires_visible_issue_and_current_session_owner() {
        for (viewer, priority, related, issue_exists, bound, expected) in [
            (86, 0, false, true, true, Ok(86)),
            (7, 4, true, true, true, Ok(86)),
            (7, 4, false, true, true, Err("Project task not found")),
            (7, 4, true, false, true, Err("Project task not found")),
            (
                7,
                4,
                true,
                true,
                false,
                Err("Project session binding not found"),
            ),
        ] {
            let fixture = MysqlRows::start_results(move |sql| {
                let rows = |row: Row, include: bool| {
                    let result = if include { vec![row.clone()] } else { vec![] };
                    (row, result)
                };
                if sql.starts_with(
                    "SELECT users.is_active AS users_is_active FROM users WHERE users.id = ",
                ) {
                    return rows(vec![("users_is_active", Column::I8(1))], true);
                }
                if sql.starts_with("SELECT kinds.id AS kinds_id") {
                    return rows(vec![("kinds_id", Column::Null)], false);
                }
                let id = ("loop_items_id", Column::Text("9".into()));
                if sql.contains("anon_3_priority") {
                    return rows(
                        vec![
                            id,
                            ("anon_3_priority", Column::I64(priority)),
                            ("anon_1", Column::Null),
                            ("loop_items_public_id", Column::Null),
                            ("loop_items_project_key", Column::Null),
                            ("loop_items_name", Column::Null),
                            ("loop_items_description", Column::Null),
                            ("loop_items_created_by_user_id", Column::I32(86)),
                            ("loop_items_status", Column::Text("active".into())),
                            ("loop_items_version", Column::I64(1)),
                            ("loop_items_created_at", Column::Null),
                            ("loop_items_updated_at", Column::Null),
                            ("loop_items_metadata", Column::Null),
                        ],
                        true,
                    );
                }
                if sql.contains("resource_type IN ('project')") {
                    return rows(
                        vec![
                            id,
                            ("anon_1", Column::Null),
                            ("loop_items_name", Column::Null),
                            ("loop_items_metadata", Column::Null),
                        ],
                        true,
                    );
                }
                if sql.contains("resource_members.resource_type = 'CloudProject'") {
                    return rows(vec![("resource_members_role", Column::Null)], false);
                }
                if sql.contains("resource_type = 'task'") {
                    assert!(sql.contains("loop_items.deleted_at"));
                    return rows(
                        vec![
                            ("loop_items_id", Column::Text("issue-1".into())),
                            (
                                "loop_items_metadata",
                                Column::Text(r#"{"security_level":"related"}"#.into()),
                            ),
                        ],
                        issue_exists,
                    );
                }
                if sql.starts_with("SELECT loop_items.id FROM loop_items") {
                    assert!(sql.contains("loop_items.assignee_user_id = 7"));
                    return rows(vec![("id", Column::Text("issue-1".into()))], related);
                }
                if sql.contains("FROM loop_item_executions") {
                    return rows(vec![("loop_item_executions_id", Column::Null)], false);
                }
                if sql.contains("resource_type IN ('execution')") {
                    assert!(sql.contains("loop_items.unlinked_at"));
                    assert!(sql.contains("loop_items.deleted_at"));
                    return rows(vec![("loop_items_task_user_id", Column::I32(86))], bound);
                }
                assert!(sql.contains("FROM project_chat_messages"), "{sql}");
                rows(vec![("project_chat_messages_id", Column::Null)], false)
            })
            .await;
            let route = resolve_project_transcript(
                &fixture.mysql,
                viewer,
                "owning-device",
                "runtime-task",
                &ProjectScope {
                    project_id: "9",
                    issue_id: "issue-1",
                },
            )
            .await;
            match expected {
                Ok(owner) => {
                    let route = route.expect("authorized project task");
                    assert_eq!(route.owner_user_id, owner);
                    assert_eq!(route.device_id, "owning-device");
                    assert_eq!(route.task_id, "runtime-task");

                    let history =
                        crate::runtime_work_transcript_access::resolve_owned_project_transcript(
                            &fixture.mysql,
                            viewer,
                            "owning-device",
                            "runtime-task",
                            &ProjectScope {
                                project_id: "9",
                                issue_id: "issue-1",
                            },
                        )
                        .await;
                    if viewer == owner {
                        assert_eq!(history.unwrap().task_id, "runtime-task");
                    } else {
                        let denied = history.err().expect("member cannot read native history");
                        assert_eq!(denied.status(), StatusCode::NOT_FOUND);
                    }
                }
                Err(detail) => {
                    let error = route.err().expect("denied project task");
                    assert_eq!(
                        error.detail_message(),
                        Some(detail),
                        "{error:?}; viewer={viewer}, related={related}, issue={issue_exists}, bound={bound}"
                    );
                }
            }
        }
    }
}
