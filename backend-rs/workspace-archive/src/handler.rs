// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Executor and sandbox workspace archive and restore endpoints.
//!
//! Mirrors `app/api/endpoints/internal/workspace_archives.py`:
//! * `POST .../{task_id}/archive-sandbox` archives the sandbox workspace and
//!   persists the descriptor on the task (`archive_sandbox_workspace`);
//! * `POST .../{task_id}/restore-sandbox` restores the sandbox workspace from
//!   the stored archive (`restore_sandbox_workspace`).
//!
//! All require internal service authentication before loading the active task.
use brz_http_server::StatusCode;
use brz_mysql::Json;
use serde::Serialize;
use serde_json::{Value, json};
use wegent_identity::internal_auth::InternalService;

use crate::ArchiveState;
use crate::http_compat::FastApiError;
use crate::sandbox::{self, ArchiveInfo, SandboxArchiveOutcome};

use super::service::{self, RestoreOutcome};

/// The `validation_exception_handler` detail line.
const VALIDATION_FAILED: &str = "Request parameter validation failed";

/// Decode one column of the ORM's labeled task projection.
///
/// `_get_active_task` runs `db.query(TaskResource)`, so SQLAlchemy aliases each
/// column with the resolved physical table (`tasks_0878_user_id`). That prefix
/// varies by shard, so the column is resolved by its fixed projection position
/// instead of its wire name.
fn projected_task_column<T: brz_mysql::FromMysqlCol>(
    task: &brz_mysql::MysqlRow,
    column: &str,
) -> Result<T, FastApiError> {
    wegent_task_store::projection::task_column::<T>(task, column)
        .ok_or_else(|| internal_error(brz_mysql::MysqlError::ColumnNotFound(column.to_owned())))
}

/// `SandboxArchiveRequest` (`workspace_archives.py`): `executor_name` is
/// required, `executor_namespace` defaults to the empty string.
#[derive(Debug)]
struct SandboxArchiveRequest {
    executor_name: String,
    executor_namespace: String,
}

impl SandboxArchiveRequest {
    /// Validate a decoded JSON body the way pydantic validates
    /// `SandboxArchiveRequest` before the endpoint runs. Unknown keys are
    /// ignored.
    fn from_value(value: Value) -> Result<Self, FastApiError> {
        let Value::Object(object) = value else {
            return Err(validation_error(
                vec!["body"],
                "model_attributes_type",
                "Input should be a valid dictionary or object to extract fields from",
                value,
            ));
        };
        let executor_name = match object.get("executor_name") {
            Some(Value::String(name)) => name.clone(),
            Some(other) => {
                return Err(validation_error(
                    vec!["body", "executor_name"],
                    "string_type",
                    "Input should be a valid string",
                    other.clone(),
                ));
            }
            None => {
                return Err(validation_error(
                    vec!["body", "executor_name"],
                    "missing",
                    "Field required",
                    Value::Null,
                ));
            }
        };
        let executor_namespace = match object.get("executor_namespace") {
            None => String::new(),
            Some(Value::String(namespace)) => namespace.clone(),
            Some(other) => {
                return Err(validation_error(
                    vec!["body", "executor_namespace"],
                    "string_type",
                    "Input should be a valid string",
                    other.clone(),
                ));
            }
        };
        Ok(Self {
            executor_name,
            executor_namespace,
        })
    }
}

/// `SandboxRestoreResponse` (`workspace_archives.py`): the restore outcome and
/// the echoed task id, in the source model's field order. `success` reports the
/// request was accepted and `skipped` the no-archive fast path.
#[derive(Debug, Serialize)]
struct SandboxRestoreResponse {
    success: bool,
    task_id: i64,
    skipped: bool,
}

/// `POST /api/internal/workspace-archives/{task_id}/restore-sandbox`.
#[brz_http_server::post(
    "/api/internal/workspace-archives/:task_id/restore-sandbox",
    group = workspace_archive
)]
async fn restore_sandbox(
    #[auth] _service: InternalService,
    #[inject(state)] state: &ArchiveState,
    task_id: i64,
    body: Value,
) -> Result<SandboxRestoreResponse, FastApiError> {
    let request = SandboxArchiveRequest::from_value(body)?;
    restore_sandbox_workspace(state, task_id, request).await
}

/// Handler body, separated from body extraction for tests.
async fn restore_sandbox_workspace(
    state: &ArchiveState,
    task_id: i64,
    request: SandboxArchiveRequest,
) -> Result<SandboxRestoreResponse, FastApiError> {
    // `_get_active_task`: no owner filter, so the id's own active task.
    let task = state
        .task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(internal_error)?;
    let Some(task) = task else {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Task not found",
        ));
    };
    let task_json = projected_task_column::<Json<Value>>(&task, "json")?.0;

    let outcome = service::restore_workspace(
        &state.http,
        &state.executor_manager,
        task_id,
        &task_json,
        &request.executor_name,
        &request.executor_namespace,
    )
    .await;
    restore_response(task_id, outcome, &task_json)
}

/// `SandboxArchiveResponse` (`workspace_archives.py:34`): the archive outcome,
/// the echoed task id, and the stored descriptor. The sandbox endpoint inherits
/// `ManualArchiveResponse` but widens `archive` to `ArchiveInfo | None` because
/// an empty sandbox answers with a null descriptor.
#[derive(Debug, Serialize)]
struct ManualArchiveResponse {
    success: bool,
    task_id: i64,
    archive: Option<ArchiveInfo>,
}

#[brz_http_server::post(
    "/api/internal/workspace-archives/:task_id/archive",
    group = workspace_archive
)]
async fn manual_archive(
    #[auth] _service: InternalService,
    #[inject(state)] state: &ArchiveState,
    task_id: i64,
) -> Result<ManualArchiveResponse, FastApiError> {
    let task = state
        .task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Task not found"))?;
    let owner_id = projected_task_column::<i64>(&task, "user_id")?;
    let (name, namespace) =
        wegent_task_store::task_store_executor_reference::latest_archive_executor(
            &state.mysql,
            state.task_store.table_templates(),
            task_id,
            owner_id,
        )
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "No active executor found for task")
        })?;
    let failed = || {
        FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to archive workspace",
        )
    };
    if !sandbox::archive_enabled() {
        return Err(failed());
    }
    let archive = super::save::archive_executor(
        &state.http,
        &state.executor_manager,
        state.task_store.as_ref(),
        task_id,
        owner_id,
        &name,
        &namespace,
    )
    .await
    .map_err(|error| {
        tracing::error!(task_id, %error, "manual workspace archive failed");
        failed()
    })?;
    Ok(ManualArchiveResponse {
        success: true,
        task_id,
        archive: Some(archive),
    })
}

/// `POST /api/internal/workspace-archives/{task_id}/archive-sandbox`.
#[brz_http_server::post(
    "/api/internal/workspace-archives/:task_id/archive-sandbox",
    group = workspace_archive
)]
async fn archive_sandbox(
    #[auth] _service: InternalService,
    #[inject(state)] state: &ArchiveState,
    #[inject(storage_http)] storage_http: brz_http::RequestHttp<'_>,
    #[inject(executor_archive_http)] executor_http: brz_http::RequestHttp<'_>,
    task_id: i64,
    body: Value,
) -> Result<ManualArchiveResponse, FastApiError> {
    let request = SandboxArchiveRequest::from_value(body)?;
    archive_sandbox_workspace(state, &storage_http, &executor_http, task_id, request).await
}

/// `archive_sandbox_workspace` (`workspace_archives.py:100`): load the active
/// task, archive its sandbox workspace, persist the descriptor on the task,
/// and echo it back.
async fn archive_sandbox_workspace(
    state: &ArchiveState,
    storage_http: &brz_http::RequestHttp<'_>,
    executor_http: &brz_http::RequestHttp<'_>,
    task_id: i64,
    request: SandboxArchiveRequest,
) -> Result<ManualArchiveResponse, FastApiError> {
    // `_get_active_task`: no owner filter, so the id's own active task.
    let task = state
        .task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(internal_error)?;
    let Some(task) = task else {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Task not found",
        ));
    };
    let owner_id = projected_task_column::<i64>(&task, "user_id")?;

    if !sandbox::archive_enabled() {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "workspace_archive_disabled",
        ));
    }
    let generation = wegent_identity::wework_auth_tokens::uuid4_hex()?;
    if !state
        .task_store
        .reserve_sandbox_archive(task_id, owner_id, &generation)
        .await
        .map_err(internal_error)?
    {
        return Err(archive_failed());
    }

    // `archive_service.archive_workspace(..., runtime_type="sandbox")`; the
    // source returns `EMPTY_SANDBOX` when the sandbox has no data, every other
    // failure as `None` (rendered as a 500), and a descriptor when archived.
    let archive = match sandbox::archive_workspace(
        storage_http,
        executor_http,
        &state.executor_manager,
        task_id,
        &request.executor_name,
        &request.executor_namespace,
        &generation,
    )
    .await
    {
        SandboxArchiveOutcome::Archived(archive) => Some(archive),
        SandboxArchiveOutcome::EmptySandbox => None,
        SandboxArchiveOutcome::Failed => return Err(archive_failed()),
    };

    // Upload may take minutes. Patch only status.archive on the current row,
    // so changes made while the sandbox was uploading survive.
    let descriptor = archive
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| archive_failed())?;
    let saved = state
        .task_store
        .finish_sandbox_archive(
            task_id,
            owner_id,
            &generation,
            descriptor.as_deref(),
            chrono::Local::now().naive_local(),
        )
        .await
        .map_err(internal_error)?;
    if !saved {
        return Err(archive_failed());
    }
    if archive.is_some() {
        state
            .task_store
            .refresh_task(task_id, owner_id)
            .await
            .map_err(internal_error)?;
    }

    Ok(ManualArchiveResponse {
        success: true,
        task_id,
        archive,
    })
}

/// `HTTPException(status_code=500, detail="Failed to archive sandbox")`.
fn archive_failed() -> FastApiError {
    FastApiError::detail(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Failed to archive sandbox",
    )
}

/// Acknowledge restoration or the absence of a usable archive. Preserve the
/// conflict response for a restore attempt that failed.
///
/// ```python
/// if restored:
///     return SandboxRestoreResponse(success=True, task_id=task_id)
/// status = (task.json or {}).get("status") or {}
/// archive = status.get("archive") or {}
/// if not archive.get("storageKey"):
///     return SandboxRestoreResponse(success=True, task_id=task_id, skipped=True)
/// raise HTTPException(status_code=409, detail="sandbox_archive_restore_failed")
/// ```
fn restore_response(
    task_id: i64,
    outcome: RestoreOutcome,
    task_json: &Value,
) -> Result<SandboxRestoreResponse, FastApiError> {
    if matches!(outcome, RestoreOutcome::Restored(_)) {
        return Ok(SandboxRestoreResponse {
            success: true,
            task_id,
            skipped: false,
        });
    }
    // A falsy `storageKey` ("", JSON null, a missing field) means the task has
    // no stored archive to restore, so the endpoint reports a skip.
    if matches!(outcome, RestoreOutcome::Unavailable) || !stored_archive_key_is_truthy(task_json)? {
        return Ok(SandboxRestoreResponse {
            success: true,
            task_id,
            skipped: true,
        });
    }
    Err(FastApiError::detail(
        StatusCode::CONFLICT,
        "sandbox_archive_restore_failed",
    ))
}

/// `status.get("archive") or {}` -> `archive.get("storageKey")` evaluated for
/// Python truthiness, as the endpoint re-reads the descriptor from `task.json`.
///
/// A falsy value stands in for `{}`, so an absent, empty, or `null`
/// `status`/`archive` has no storage key. A truthy non-object raises
/// `AttributeError` in the source, which the application's `Exception` handler
/// renders as the 500 body.
fn stored_archive_key_is_truthy(task_json: &Value) -> Result<bool, FastApiError> {
    let Some(task) = object_or_empty(task_json)? else {
        return Ok(false);
    };
    let Some(status) = field_or_empty(task, "status")? else {
        return Ok(false);
    };
    let Some(archive) = field_or_empty(status, "archive")? else {
        return Ok(false);
    };
    Ok(archive
        .get("storageKey")
        .is_some_and(brz_json::adapters::python_truthy))
}

/// `object.get(key) or {}`: the object at `key`, or `None` when the key is
/// absent or its value is falsy. A truthy non-object raises the source's
/// `AttributeError`.
fn field_or_empty<'a>(
    object: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<&'a serde_json::Map<String, Value>>, FastApiError> {
    object.get(key).map_or(Ok(None), object_or_empty)
}

/// `value or {}`: a falsy value becomes an empty object; a truthy non-object
/// is the source's `AttributeError`.
fn object_or_empty(value: &Value) -> Result<Option<&serde_json::Map<String, Value>>, FastApiError> {
    match value {
        Value::Object(object) => Ok((!object.is_empty()).then_some(object)),
        value if brz_json::adapters::python_truthy(value) => Err(FastApiError::unhandled()),
        _ => Ok(None),
    }
}

/// An unwrapped dependency failure renders the application's
/// `python_exception_handler` body.
fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "workspace archive dependency failure");
    FastApiError::unhandled()
}

/// `{"error_code":422,"detail":"Request parameter validation failed","errors":[...]}`
/// — the source `validation_exception_handler` body.
fn validation_error(location: Vec<&str>, kind: &str, message: &str, input: Value) -> FastApiError {
    FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({
            "error_code": 422,
            "detail": VALIDATION_FAILED,
            "errors": [
                {"type": kind, "loc": location, "msg": message, "input": input},
            ],
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_valid_request_and_ignores_unknown_keys() {
        let request = SandboxArchiveRequest::from_value(json!({
            "executor_name": "wegent-task-x",
            "executor_namespace": "",
            "extra": 1,
        }))
        .unwrap();
        assert_eq!(request.executor_name, "wegent-task-x");
        assert_eq!(request.executor_namespace, "");
    }

    #[test]
    fn defaults_the_namespace_when_absent() {
        let request = SandboxArchiveRequest::from_value(json!({"executor_name": "x"})).unwrap();
        assert_eq!(request.executor_namespace, "");
    }

    #[test]
    fn rejects_a_missing_name_and_wrong_types() {
        assert!(SandboxArchiveRequest::from_value(json!({})).is_err());
        assert!(SandboxArchiveRequest::from_value(json!({"executor_name": 1})).is_err());
        assert!(
            SandboxArchiveRequest::from_value(
                json!({"executor_name": "x", "executor_namespace": null})
            )
            .is_err()
        );
        assert!(SandboxArchiveRequest::from_value(json!([])).is_err());
    }

    #[test]
    fn response_serializes_the_source_field_order() {
        let body = SandboxRestoreResponse {
            success: true,
            task_id: 228_011_223_960_243,
            skipped: true,
        };
        assert_eq!(
            serde_json::to_string(&body).unwrap(),
            r#"{"success":true,"task_id":228011223960243,"skipped":true}"#
        );
    }

    /// `SandboxRestoreResponse.skipped` defaults to `False`, and FastAPI
    /// serializes model defaults, so the restored path still emits the field.
    #[test]
    fn a_restored_task_acknowledges_without_the_skip_marker() {
        let response = restore_response(
            228_011_223_960_243,
            RestoreOutcome::Restored(json!({})),
            &json!({"status": {}}),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_string(&response).unwrap(),
            r#"{"success":true,"task_id":228011223960243,"skipped":false}"#
        );
    }

    /// The recorded skip path: no stored archive, so the endpoint answers 200
    /// with `success` and `skipped` both true (the recorded body is
    /// `{"success":true,"task_id":228011223960243,"skipped":true}`).
    #[test]
    fn a_task_without_a_stored_archive_is_skipped() {
        for task_json in [
            json!({}),
            json!({"status": null}),
            json!({"status": {}}),
            json!({"status": {"archive": null}}),
            json!({"status": {"archive": {}}}),
            json!({"status": {"archive": {"storageKey": null}}}),
            json!({"status": {"archive": {"storageKey": ""}}}),
            json!({"status": {"archive": {"storageKey": false}}}),
            json!({"status": []}),
            json!({"status": 0}),
        ] {
            let response = restore_response(7, RestoreOutcome::NotRestored, &task_json).unwrap();
            assert!(response.success, "{task_json}");
            assert!(response.skipped, "{task_json}");
        }
    }

    #[test]
    fn a_definitively_unavailable_archive_is_skipped() {
        let task = json!({"status": {"archive": {"storageKey": "workspace-archives/7/a.tar.gz"}}});
        let response = restore_response(7, RestoreOutcome::Unavailable, &task).unwrap();
        assert!(response.success && response.skipped);
    }

    /// A stored archive that failed to restore is the source's 409 with the
    /// `sandbox_archive_restore_failed` detail, not a skip.
    #[test]
    fn a_stored_archive_that_did_not_restore_conflicts() {
        let error = restore_response(
            7,
            RestoreOutcome::NotRestored,
            &json!({"status": {"archive": {"storageKey": "workspace-archives/7/a.tar.gz"}}}),
        )
        .unwrap_err();
        assert_eq!(error.status(), StatusCode::CONFLICT);
        assert_eq!(
            error.validation_detail(),
            "\"sandbox_archive_restore_failed\""
        );
    }

    /// A truthy non-object `status` or `archive` is the source's
    /// `AttributeError`, rendered by the application's `Exception` handler.
    #[test]
    fn a_non_object_descriptor_is_an_unhandled_failure() {
        for task_json in [
            json!({"status": "not an object"}),
            json!({"status": {"archive": "not an object"}}),
            json!({"status": [1]}),
            json!({"status": 1}),
        ] {
            let error = restore_response(7, RestoreOutcome::NotRestored, &task_json).unwrap_err();
            assert_eq!(
                error.status(),
                StatusCode::INTERNAL_SERVER_ERROR,
                "{task_json}"
            );
        }
    }

    #[test]
    fn validation_body_uses_the_application_handler_shape() {
        let error = validation_error(
            vec!["body", "executor_name"],
            "missing",
            "Field required",
            Value::Null,
        );
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        // `validation_detail` returns the raw JSON of the `detail` field; the
        // custom handler body carries the fixed detail line plus `errors`.
        assert_eq!(
            error.validation_detail(),
            format!("\"{VALIDATION_FAILED}\"")
        );
    }

    fn archive_info() -> ArchiveInfo {
        ArchiveInfo {
            storage_key: "workspace-archives/7/archive.tar.gz".to_owned(),
            archived_at: "2026-11-26T18:55:24.821687+08:00".to_owned(),
            expires_at: "2026-12-26T18:55:24.821695+08:00".to_owned(),
            size_bytes: Some(6816),
            session_file_included: false,
            git_included: false,
        }
    }

    #[test]
    fn the_manual_archive_response_serializes_success_task_and_archive() {
        let body = ManualArchiveResponse {
            success: true,
            task_id: 542_883_866_385_243,
            archive: Some(archive_info()),
        };
        assert_eq!(
            serde_json::to_string(&body).unwrap(),
            "{\"success\":true,\"task_id\":542883866385243,\"archive\":{\
             \"storageKey\":\"workspace-archives/7/archive.tar.gz\",\
             \"archivedAt\":\"2026-11-26T18:55:24.821687+08:00\",\
             \"expiresAt\":\"2026-12-26T18:55:24.821695+08:00\",\
             \"sizeBytes\":6816,\"sessionFileIncluded\":false,\"gitIncluded\":false}}"
        );
    }

    /// `SandboxArchiveResponse` widens `archive` to `ArchiveInfo | None`, so an
    /// empty sandbox answers `{"success":true,...,"archive":null}`.
    #[test]
    fn an_empty_sandbox_serializes_a_null_archive() {
        let body = ManualArchiveResponse {
            success: true,
            task_id: 542_883_866_385_243,
            archive: None,
        };
        assert_eq!(
            serde_json::to_string(&body).unwrap(),
            r#"{"success":true,"task_id":542883866385243,"archive":null}"#
        );
    }
}
