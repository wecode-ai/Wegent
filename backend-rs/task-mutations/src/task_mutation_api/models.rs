// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request and response models for the task mutation endpoints.
use serde::{Deserialize, Serialize};

use brz_http_server::StatusCode;
use brz_json::OpaqueJson;
use serde_json::{Value, json};
use wegent_http_compat::{FastApiError, validation};

/// `MAX_TASK_DELETE_BATCH_SIZE` (`app/schemas/task.py`).
pub const MAX_TASK_DELETE_BATCH_SIZE: usize = 50;

/// `{"message": "Task deleted successfully"}` (`delete_task`).
#[derive(Debug, Serialize)]
pub(crate) struct TaskDeleted {
    pub message: &'static str,
}

impl TaskDeleted {
    pub(crate) const fn new() -> Self {
        Self {
            message: "Task deleted successfully",
        }
    }
}

/// `TaskArchiveBatchResponse` (`app/schemas/task.py`): field order `message`,
/// `count`.
#[derive(Debug, Serialize)]
pub(crate) struct TaskArchiveBatchResponse {
    pub message: &'static str,
    pub count: i64,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectResults>,
}

#[derive(Debug, Default, Serialize)]
pub(super) struct ProjectResults {
    pub failed_task_ids: Vec<String>,
    pub deleted_task_ids: Vec<String>,
    pub busy_task_ids: Vec<String>,
    pub queued_task_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Id {
    Number(i64),
    Text(String),
}

impl Id {
    fn parse<E: serde::de::Error>(self) -> Result<i64, E> {
        match self {
            Self::Number(id) => Ok(id),
            Self::Text(raw) => raw.trim().parse().map_err(E::custom),
        }
    }
}

fn ids<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<i64>, D::Error> {
    Vec::<Id>::deserialize(d)?
        .into_iter()
        .map(Id::parse)
        .collect()
}

fn project_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    Option::<Id>::deserialize(d)?.map(Id::parse).transpose()
}

/// `TaskBulkDeleteRequest`: `task_ids` with `min_length=1`, `max_length=50`.
#[derive(Debug, Deserialize)]
pub(crate) struct TaskBulkDeleteRequest {
    #[serde(default, deserialize_with = "project_id")]
    pub project_id: Option<i64>,
    #[serde(default)]
    pub isolate_cleanup_budget: bool,
    #[serde(default, deserialize_with = "ids")]
    pub task_ids: Vec<i64>,
}

impl TaskBulkDeleteRequest {
    pub(crate) fn decode(mut body: Value) -> Result<Self, FastApiError> {
        const FIELD: &str = "isolate_cleanup_budget";
        const INVALID_BATCH: &str = "Isolated cleanup requires a project batch of at most 10 tasks";
        let original_flag = body.get(FIELD).cloned();
        validation::validate(
            &mut body,
            &[validation::defaulted(FIELD, validation::Rule::Boolean)],
        )?;
        let request = Self::deserialize(&body).map_err(|_| {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Request parameter validation failed",
            )
        })?;
        request
            .validate()
            .map_err(|detail| FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, detail))?;
        if request.isolate_cleanup_budget
            && (request.project_id.is_none() || request.task_ids.len() > 10)
        {
            body[FIELD] = original_flag.unwrap_or_default();
            return Err(FastApiError::request_validation(json!([{
                "type": "value_error",
                "loc": ["body"],
                "msg": format!("Value error, {INVALID_BATCH}"),
                "input": body,
                "ctx": {"error": INVALID_BATCH},
            }])));
        }
        Ok(request)
    }

    /// Validate the list bounds the source declares as field constraints; a
    /// violation is the FastAPI 422 the route renders.
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.project_id.is_some_and(|id| id <= 0) {
            return Err("project_id must be greater than 0".to_owned());
        }
        if self.task_ids.is_empty() {
            return Err("task_ids must contain at least 1 item".to_owned());
        }
        if self.task_ids.len() > MAX_TASK_DELETE_BATCH_SIZE {
            return Err(format!(
                "task_ids must contain at most {MAX_TASK_DELETE_BATCH_SIZE} items"
            ));
        }
        Ok(())
    }
}

/// `cancel_task`'s returned dict (`app/api/endpoints/adapter/tasks.py:679`):
/// `{"message": ..., "status": ...}` in declaration order.
#[derive(Debug, Serialize)]
pub struct TaskCancelResponse {
    pub message: &'static str,
    pub status: &'static str,
}

impl TaskCancelResponse {
    /// `_cancel_chat_shell_task` with a running assistant subtask.
    pub(crate) const fn chat_stopped() -> Self {
        Self {
            message: "Chat stopped successfully",
            status: "CANCELLED",
        }
    }

    /// `_cancel_chat_shell_task` without a running stream; the task is
    /// finalized as COMPLETED.
    pub(crate) const fn no_running_stream() -> Self {
        Self {
            message: "No running stream to cancel",
            status: "COMPLETED",
        }
    }

    /// `cancel_task` while a cancellation is already in progress.
    pub(crate) const fn already_cancelling() -> Self {
        Self {
            message: "Task is already being cancelled",
            status: "CANCELLING",
        }
    }

    /// `_cancel_executor_task`'s accepted request.
    pub(crate) const fn cancel_accepted() -> Self {
        Self {
            message: "Cancel request accepted",
            status: "CANCELLED",
        }
    }
}

/// `TaskUpdate` (`app/schemas/task.py`): the fields `update_task` consumes.
#[brz_json::model]
#[derive(Debug, Default, Deserialize)]
pub struct TaskUpdateBody {
    #[json(presence)]
    pub title: String,
    #[json(presence)]
    pub prompt: String,
    #[json(presence)]
    pub status: String,
    #[json(presence)]
    pub progress: i64,
    #[json(presence)]
    pub result: OpaqueJson,
    #[json(presence)]
    pub error_message: String,
    #[json(presence)]
    pub git_url: String,
    #[json(presence)]
    pub git_repo_id: i64,
}

/// `TaskInDB` (`app/schemas/task.py`): the `PUT /api/tasks/{task_id}`
/// response, in the source model's declaration order. Fields whose stored JSON
/// passes through unchanged are `OpaqueJson` so a present `null` and a nested
/// document survive verbatim.
#[derive(Debug, Serialize)]
pub struct TaskInDbResponse {
    pub title: OpaqueJson,
    #[serde(rename = "type")]
    pub kind: String,
    pub task_type: String,
    pub team_id: Option<i64>,
    pub git_url: String,
    pub git_repo: String,
    pub git_repo_id: i64,
    pub git_domain: String,
    pub branch_name: String,
    pub prompt: OpaqueJson,
    pub status: String,
    pub progress: OpaqueJson,
    pub result: Option<OpaqueJson>,
    pub error_message: Option<OpaqueJson>,
    pub id: i64,
    pub user_id: i64,
    pub user_name: String,
    pub project_id: i64,
    pub client_origin: String,
    pub created_at: Option<OpaqueJson>,
    pub updated_at: Option<OpaqueJson>,
    pub completed_at: Option<OpaqueJson>,
    pub is_group_chat: bool,
    pub preserve_executor: bool,
    pub execution_workspace_source: Option<String>,
    pub execution_workspace_path: Option<String>,
}
