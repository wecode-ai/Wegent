// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v1/loop-items/{item_id}/tasks` — bind a Runtime session to one
//! loop item.
//!
//! Mirrors `app.api.endpoints.deliveries.bind_loop_item_task`:
//! `external_loop_item_provider.ensure_shadow(db, item_id, current_user.id)`
//! then `loop_item_service.bind_task(db, item_id, values, current_user.id)`,
//! serialized as `LoopItemTaskBindingResponse`.
//!
//! The HTTP layer resolves the authenticated caller, the Issue access and the
//! `IssueAction.EXECUTE` permission, and validates the optional backend task
//! (`_validate_backend_task`). The transactional binding persistence lives in
//! `wegent_project_coordination::loop_tasks::task_binding`.

use crate::config::AuthConfig;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

use brz_http_server::{Response, StatusCode};

use crate::http_compat::FastApiError;
use crate::issue_assignment::repository::{item_on, require_access};
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as q,
    transaction_outcome::{Completion, run},
};
use wegent_project_coordination::project_issues::IssueStore;
use wegent_task_views::ExecutorUser;

use wegent_project_coordination::loop_tasks::task_binding::{
    TaskBindingInput, TaskBindingRejection, bind_context_on, refresh, reserve_on,
};

use super::external_shadow::ensure_binding_shadow;
use super::handler::{BindingResponse, binding_response};
use super::http_error::HttpError;
use super::item_access::todo_not_found;
use brz_mysql::MysqlTransaction;

/// Metadata keys replayed from `executionContext` (`_task_binding_metadata`).
const EXECUTION_CONTEXT_KEYS: [&str; 6] = [
    "runtime",
    "providerInstanceId",
    "threadId",
    "workspacePath",
    "workspaceKind",
    "worktreeId",
];

/// `LoopItemTaskBind` (`app.schemas.delivery`).
///
/// `populate_by_name=True` accepts both the camelCase alias and the model
/// field name; `Option` fields follow the pydantic defaults. Field bounds are
/// validated in [`Self::validate`].
#[derive(Debug, Deserialize)]
pub(super) struct LoopItemTaskBind {
    #[serde(rename = "expectedBindingId", alias = "expected_binding_id")]
    expected_binding_id: Option<String>,
    #[serde(rename = "expectedProjectId", alias = "expected_project_id")]
    expected_project_id: Option<String>,
    #[serde(default, rename = "returnSelection", alias = "return_selection")]
    return_selection: bool,
    #[serde(rename = "standInPending", alias = "stand_in_pending")]
    stand_in_pending: Option<bool>,
    #[serde(rename = "standInConversationId", alias = "stand_in_conversation_id")]
    stand_in_conversation_id: Option<String>,
    #[serde(rename = "deviceId", alias = "device_id")]
    device_id: String,
    #[serde(rename = "taskId", alias = "task_id")]
    task_id: String,
    #[serde(rename = "taskTitle", alias = "task_title")]
    task_title: Option<String>,
    #[serde(rename = "backendTaskId", alias = "backend_task_id")]
    backend_task_id: Option<i64>,
    #[serde(rename = "wegentTeamId", alias = "wegent_team_id")]
    wegent_team_id: Option<i64>,
    #[serde(rename = "modelSelection", alias = "model_selection")]
    model_selection: Option<Value>,
    #[serde(rename = "executionContext", alias = "execution_context")]
    execution_context: Option<Value>,
    #[serde(rename = "workflowNodeId", alias = "workflow_node_id")]
    workflow_node_id: Option<String>,
    #[serde(rename = "humanAssignmentId", alias = "human_assignment_id")]
    human_assignment_id: Option<String>,
    #[serde(rename = "dispatchId", alias = "dispatch_id")]
    dispatch_id: Option<String>,
    #[serde(rename = "dispatchRoundId", alias = "dispatch_round_id")]
    dispatch_round_id: Option<String>,
    #[serde(rename = "assignmentId", alias = "assignment_id")]
    assignment_id: Option<String>,
    #[serde(rename = "issueAssignmentId", alias = "issue_assignment_id")]
    issue_assignment_id: Option<String>,
}

impl LoopItemTaskBind {
    /// Pydantic field validators for the bounded fields.
    fn validate(&self) -> Result<(), FastApiError> {
        let mut errors = Vec::new();
        let mut required = |field: &str, value: &str, max: usize, input: Value| {
            if value.is_empty() || value.chars().count() > max {
                errors.push(json!({
                    "type": "value_error",
                    "loc": ["body", field],
                    "msg": format!("String should have at most {max} characters"),
                    "input": input,
                }));
            }
        };
        required("deviceId", &self.device_id, 100, json!(self.device_id));
        required("taskId", &self.task_id, 255, json!(self.task_id));
        if let Some(value) = &self.task_title
            && value.chars().count() > 255
        {
            errors.push(json!({
                "type": "value_error",
                "loc": ["body", "taskTitle"],
                "msg": "String should have at most 255 characters",
                "input": value,
            }));
        }
        let mut optional = |field: &str, value: &Option<String>, max: usize| {
            if let Some(value) = value
                && (value.is_empty() || value.chars().count() > max)
            {
                errors.push(json!({
                    "type": "value_error",
                    "loc": ["body", field],
                    "msg": format!("String should have between 1 and {max} characters"),
                    "input": value,
                }));
            }
        };
        optional("standInConversationId", &self.stand_in_conversation_id, 255);
        optional("workflowNodeId", &self.workflow_node_id, 64);
        optional("humanAssignmentId", &self.human_assignment_id, 64);
        optional("dispatchId", &self.dispatch_id, 255);
        optional("dispatchRoundId", &self.dispatch_round_id, 128);
        optional("assignmentId", &self.assignment_id, 128);
        optional("issueAssignmentId", &self.issue_assignment_id, 128);
        if let Some(value) = &self.workflow_node_id
            && !value.is_empty()
            && !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            errors.push(json!({
                "type": "string_pattern_mismatch",
                "loc": ["body", "workflowNodeId"],
                "msg": "String should match pattern '^[A-Za-z0-9_-]+$'",
                "input": value,
            }));
        }
        if self.wegent_team_id.is_some_and(|value| value <= 0) {
            errors.push(json!({
                "type": "greater_than",
                "loc": ["body", "wegentTeamId"],
                "msg": "Input should be greater than 0",
                "input": self.wegent_team_id,
            }));
        }
        if errors.is_empty() {
            return Ok(());
        }
        Err(FastApiError::request_validation(errors))
    }
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/tasks")]
async fn bind_loop_item_task(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: &brz_http::Client,
    #[inject(auth_config)] auth: &AuthConfig,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    item_id: &str,
    #[auth] current_user: ExecutorUser,
    body: LoopItemTaskBind,
) -> Result<Response, FastApiError> {
    // Both project checks load ORM entities, including the workspace and
    // its grants. Keep that projection across the reservation between them.
    let binding = bind_task(
        IssueStore {
            mysql,
            credential_key: &auth.jwt_key,
        },
        http,
        task_store.as_ref(),
        item_id,
        current_user.id,
        &body,
    )
    .await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&binding).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

/// Handler body for `POST /api/v1/loop-items/{item_id}/tasks`.
pub(super) async fn bind_task(
    issues: IssueStore<'_>,
    http: &brz_http::Client,
    task_store: &dyn TaskStore,
    item_id: &str,
    user_id: i32,
    values: &LoopItemTaskBind,
) -> Result<BindingResponse, FastApiError> {
    values.validate()?;
    ensure_binding_shadow(issues, http, item_id, user_id).await?;
    let metadata = binding_metadata(values);
    let input = TaskBindingInput {
        device_id: &values.device_id,
        task_id: &values.task_id,
        task_title: values.task_title.as_deref(),
        backend_task_id: values.backend_task_id,
        stand_in_conversation_id: values.stand_in_conversation_id.as_deref(),
        metadata,
    };
    let row = run(
        issues.mysql,
        async |tx| {
            let locked = item_on(&mut &mut *tx, item_id, true)
                .await
                .map_err(internal)?
                .ok_or_else(todo_not_found)?;
            let item = &locked.entity;
            if values
                .expected_project_id
                .as_deref()
                .is_some_and(|id| id != item.cloud_project_id)
            {
                return Err(todo_not_found());
            }
            let access = if item.cloud_project_id.is_empty() {
                if item.created_by_user_id != Some(user_id) {
                    let participant: Option<brz_mysql::MysqlRow> = tx
                        .fetch_optional(participation_sql(item_id, user_id), ())
                        .await
                        .map_err(internal)?;
                    if participant.is_none() {
                        return Err(todo_not_found());
                    }
                }
                None
            } else {
                Some(
                    require_access(&mut &mut *tx, &locked, user_id, None)
                        .await
                        .map_err(HttpError::into_fastapi)?,
                )
            };
            if let Some(reason) = reserve_on(tx, item, user_id, &input)
                .await
                .map_err(internal)?
            {
                return Err(rejection_error(reason));
            }
            if let Some(access) = access {
                let execution = require_access(&mut &mut *tx, &locked, user_id, Some(&access))
                    .await
                    .map_err(HttpError::into_fastapi)?;
                if !execution.can_execute() {
                    return Err(FastApiError::forbidden("Insufficient permission"));
                }
            }
            if let Some(backend) = values.backend_task_id
                && task_store
                    .get_active_states_task_owned(backend, user_id)
                    .await
                    .map_err(internal)?
                    .is_none()
            {
                return Err(FastApiError::not_found("Task not found"));
            }
            let id = bind_context_on(
                tx,
                &item.cloud_project_id,
                &item.id,
                user_id,
                &input,
                values.expected_binding_id.as_deref(),
            )
            .await
            .map_err(internal)?
            .ok_or_else(binding_changed)?;
            Ok(Completion::Commit(
                refresh(tx, &id).await.map_err(internal)?,
            ))
        },
        FastApiError::internal,
    )
    .await?;
    Ok(binding_response(&row))
}

// Projectless participation excludes mere assignment or execution history.
fn participation_sql(item: &str, user: i32) -> String {
    format!(
        "SELECT loop_items.id AS loop_items_id FROM loop_items WHERE loop_items.id = {} \
        AND (loop_items.created_by_user_id = {user} OR loop_items.id IN (SELECT loop_items.loop_item_id \
        FROM loop_items WHERE loop_items.user_id = {user} AND loop_items.resource_type IN ('collaborator'))) \
        AND loop_items.resource_type IN ('task') LIMIT 1",
        q(item)
    )
}

fn binding_changed() -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, "Task binding changed")
}

fn rejection_error(rejection: TaskBindingRejection) -> FastApiError {
    match rejection {
        TaskBindingRejection::TodoNotFound | TaskBindingRejection::StandInRequiresProject => {
            todo_not_found()
        }
        TaskBindingRejection::ActiveDeviceRequired => {
            FastApiError::forbidden("Stand-in conversations require an active owned device")
        }
        TaskBindingRejection::ConversationReserved => FastApiError::detail(
            StatusCode::CONFLICT,
            "This stand-in Issue conversation is already reserved",
        ),
    }
}

/// `_task_binding_metadata(values)` (workflow node included).
fn binding_metadata(values: &LoopItemTaskBind) -> Value {
    let mut metadata = Map::new();
    if let Some(value) = values.stand_in_pending {
        metadata.insert("stand_in_pending".to_owned(), json!(value));
    }
    if let Some(value) = values.wegent_team_id {
        metadata.insert("wegent_team_id".to_owned(), json!(value));
    }
    if let Some(value) = values
        .workflow_node_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        metadata.insert("workflow_node_id".to_owned(), json!(value));
    }
    if let Some(value) = &values.model_selection {
        metadata.insert("model_selection".to_owned(), model_selection(value));
    }
    if let Some(value) = &values.execution_context
        && let Some(context) = execution_context(value)
    {
        metadata.insert("execution_context".to_owned(), context);
    }
    for (key, value) in [
        ("stand_in_conversation_id", &values.stand_in_conversation_id),
        ("human_assignment_id", &values.human_assignment_id),
        ("dispatch_id", &values.dispatch_id),
        ("dispatch_round_id", &values.dispatch_round_id),
        ("assignment_id", &values.assignment_id),
        ("issue_assignment_id", &values.issue_assignment_id),
    ] {
        if let Some(value) = value.as_deref().filter(|value| !value.is_empty()) {
            metadata.insert(key.to_owned(), json!(value));
        }
    }
    Value::Object(metadata)
}

/// `RuntimeModelSelection.model_dump(by_alias=True)`.
fn model_selection(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return Value::Null;
    };
    json!({
        "modelName": object
            .get("modelName")
            .or_else(|| object.get("model_name"))
            .cloned()
            .unwrap_or(Value::Null),
        "modelType": object
            .get("modelType")
            .or_else(|| object.get("model_type"))
            .cloned()
            .unwrap_or(Value::Null),
        "options": object.get("options").cloned().unwrap_or_else(|| json!({})),
    })
}

/// The allowed `executionContext` keys with non-blank string values.
fn execution_context(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut context = Map::new();
    for (key, field) in object {
        if EXECUTION_CONTEXT_KEYS.contains(&key.as_str())
            && let Value::String(value) = field
        {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                context.insert(key.to_owned(), json!(trimmed));
            }
        }
    }
    (!context.is_empty()).then_some(Value::Object(context))
}

fn internal(error: brz_mysql::MysqlError) -> FastApiError {
    HttpError::internal(error).into_fastapi()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projectless_binding_requires_creation_or_invitation() {
        let sql = participation_sql("issue-7", 42);
        assert!(sql.contains("created_by_user_id = 42"));
        assert!(
            sql.contains(
                "loop_items.user_id = 42 AND loop_items.resource_type IN ('collaborator')"
            )
        );
        assert!(!sql.contains("assignee_user_id"));
        assert!(!sql.contains("task_user_id"));
    }

    fn bind(execution_context: Value) -> LoopItemTaskBind {
        LoopItemTaskBind {
            expected_binding_id: None,
            expected_project_id: None,
            return_selection: false,
            stand_in_pending: Some(true),
            stand_in_conversation_id: Some("stand-in-issue-1".to_owned()),
            device_id: "device-1".to_owned(),
            task_id: "task-1".to_owned(),
            task_title: Some("title".to_owned()),
            backend_task_id: None,
            wegent_team_id: Some(7),
            model_selection: Some(json!({
                "modelName": "gpt-6",
                "options": {"collaborationMode": "default"},
                "ignored": 1,
            })),
            execution_context: Some(execution_context),
            workflow_node_id: Some("node-1".to_owned()),
            human_assignment_id: Some("human-1".to_owned()),
            dispatch_id: Some("dispatch-1".to_owned()),
            dispatch_round_id: Some("round-1".to_owned()),
            assignment_id: Some("assignment-1".to_owned()),
            issue_assignment_id: None,
        }
    }

    #[test]
    fn metadata_follows_the_source_field_order_and_filters_execution_context() {
        let value = binding_metadata(&bind(json!({
            "runtime": "  electron  ",
            "providerInstanceId": "  p-2  ",
            "threadId": "t-1",
            "workspacePath": "   ",
            "origin": {"ignored": true},
        })));
        assert_eq!(
            value,
            json!({
                "stand_in_pending": true,
                "wegent_team_id": 7,
                "workflow_node_id": "node-1",
                "model_selection": {
                    "modelName": "gpt-6",
                    "modelType": null,
                    "options": {"collaborationMode": "default"},
                },
                "execution_context": {"runtime": "electron", "providerInstanceId": "p-2", "threadId": "t-1"},
                "stand_in_conversation_id": "stand-in-issue-1",
                "human_assignment_id": "human-1",
                "dispatch_id": "dispatch-1",
                "dispatch_round_id": "round-1",
                "assignment_id": "assignment-1",
            })
        );
    }

    #[test]
    fn metadata_omits_empty_values() {
        let mut values = bind(json!({}));
        values.stand_in_pending = None;
        values.wegent_team_id = None;
        values.model_selection = None;
        values.workflow_node_id = Some(String::new());
        values.task_title = None;
        assert_eq!(
            binding_metadata(&values),
            json!({
                "stand_in_conversation_id": "stand-in-issue-1",
                "human_assignment_id": "human-1",
                "dispatch_id": "dispatch-1",
                "dispatch_round_id": "round-1",
                "assignment_id": "assignment-1",
            })
        );
    }

    #[test]
    fn recorded_bind_body_validates() {
        let values: LoopItemTaskBind = serde_json::from_value(json!({
            "humanAssignmentId": "f6a326c2-55fd-5b84-8155-96e388833531",
            "dispatchId": "direct-human:4623449425619413861",
            "dispatchRoundId": "direct",
            "assignmentId": "4623449425619413861",
            "deviceId": "9562a3b4-61a3-4217-9655-0341b231eb06",
            "taskId": "stand-in-issue-0e9a",
            "taskTitle": "fix(backend-rs): decrypt model API keys during execution preparation",
            "standInPending": true,
            "standInConversationId": "stand-in-issue-0e9a",
            "executionContext": {"origin": {"type": "issue_dispatch"}},
        }))
        .unwrap();
        assert!(values.validate().is_ok());
    }
}

mod context;
