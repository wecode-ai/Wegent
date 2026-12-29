// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `RuntimeTranscriptRequest` pydantic-compatible validation, address
//! normalization and the executor payload for
//! `POST /api/runtime-work/transcript`.
//!
//! Mirrors `app.schemas.runtime_work.RuntimeTranscriptRequest` (pydantic 2.12),
//! `runtime_work_service._normalized_address`,
//! `_runtime_address_team_id` and `_runtime_transcript_payload`.

use brz_http_server::StatusCode;
use serde_json::{Map, Value, json};

use crate::http_compat::FastApiError;
use crate::runtime_work_projection::normalize_workspace_path;

/// `VALIDATION_FAILED` (the application's `validation_exception_handler`).
const VALIDATION_FAILED: &str = "Request parameter validation failed";
/// `TRANSCRIPT_CHUNK_BYTES`: the fixed v2 transfer chunk size (360 KiB).
pub const TRANSCRIPT_CHUNK_BYTES: i64 = 360 * 1024;

/// `_normalized_address`: trim the task id, normalize the workspace path, and
/// expose only the resolved `wegentTeam` id from the private runtime handle.
pub struct NormalizedAddress {
    pub device_id: String,
    pub workspace_path: Option<String>,
    pub task_id: String,
    pub runtime_handle: Option<Value>,
}

pub(crate) fn normalized_address(request: &TranscriptRequest) -> NormalizedAddress {
    NormalizedAddress::new(
        request.device_id.clone(),
        request.workspace_path.as_deref(),
        &request.local_task_id,
        request.runtime_handle.as_ref(),
    )
}

impl NormalizedAddress {
    pub(crate) fn new(
        device_id: String,
        workspace_path: Option<&str>,
        task_id: &str,
        runtime_handle: Option<&Value>,
    ) -> Self {
        Self {
            device_id,
            workspace_path: workspace_path.and_then(normalize_workspace_path),
            task_id: task_id.trim().to_owned(),
            runtime_handle: runtime_address_team_id(runtime_handle)
                .map(|team_id| json!({"wegentTeam": {"id": team_id}})),
        }
    }

    pub(crate) fn payload(&self) -> Map<String, Value> {
        let mut payload = Map::new();
        payload.insert("deviceId".into(), json!(self.device_id));
        if let Some(workspace_path) = &self.workspace_path {
            payload.insert("workspacePath".into(), json!(workspace_path));
        }
        payload.insert("taskId".into(), json!(self.task_id));
        if let Some(runtime_handle) = &self.runtime_handle {
            payload.insert("runtimeHandle".into(), runtime_handle.clone());
        }
        payload
    }
}

/// `_runtime_address_team_id`: the positive integer `wegentTeam.id` binding.
pub(crate) fn runtime_address_team_id(handle: Option<&Value>) -> Option<i64> {
    handle?
        .get("wegentTeam")?
        .get("id")?
        .as_i64()
        .filter(|team_id| *team_id > 0)
}

/// `_runtime_transcript_payload`: the address fields followed by the paging
/// flags the caller supplied.
pub fn transcript_payload(request: &TranscriptRequest, address: &NormalizedAddress) -> Value {
    let mut payload = address.payload();
    if request.project_session.is_none()
        && let Some(thread_id) = request
            .thread_view_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    {
        payload.insert("threadId".to_string(), Value::String(thread_id.to_string()));
    }
    if let Some(limit) = request.limit {
        payload.insert("limit".to_string(), Value::from(limit));
    }
    if let Some(cursor) = request
        .before_cursor
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        payload.insert(
            "beforeCursor".to_string(),
            Value::String(cursor.to_string()),
        );
    }
    if let Some(cursor) = request
        .after_cursor
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        payload.insert("afterCursor".to_string(), Value::String(cursor.to_string()));
    }
    if request.include_full_content {
        payload.insert("includeFullContent".to_string(), Value::Bool(true));
    }
    if request.conversation_context_only {
        payload.insert("conversationContextOnly".to_string(), Value::Bool(true));
    }
    for (value, alias) in [
        (request.refresh.map(Value::from), "refresh"),
        (request.navigation_only.map(Value::from), "navigationOnly"),
        (
            request.interaction_history_only.map(Value::from),
            "interactionHistoryOnly",
        ),
        (
            request
                .reconcile_client_user_message_ids
                .as_ref()
                .map(|ids| json!(ids)),
            "reconcileClientUserMessageIds",
        ),
        (
            request.transcript_protocol_version.map(Value::from),
            "transcriptProtocolVersion",
        ),
    ] {
        if let Some(value) = value {
            payload.insert(alias.to_string(), value);
        }
    }
    if let Some(transfer) = request.transcript_transfer.as_ref() {
        payload.insert(
            "transcriptTransfer".to_string(),
            json!({"snapshotId": transfer.snapshot_id, "offset": transfer.offset}),
        );
    }
    Value::Object(payload)
}

/// `RuntimeTranscriptTransferRequest`: a validated continuation offset into an
/// immutable v2 snapshot.
#[derive(Clone)]
pub struct TranscriptTransferRequest {
    pub snapshot_id: String,
    pub offset: i64,
}

/// `RuntimeTranscriptRequest` after pydantic validation.
#[derive(Clone)]
pub struct TranscriptRequest {
    pub device_id: String,
    pub workspace_path: Option<String>,
    pub local_task_id: String,
    pub thread_view_id: Option<String>,
    pub runtime_handle: Option<Value>,
    pub limit: Option<i64>,
    pub project_session: Option<ProjectSessionRequest>,
    pub before_cursor: Option<String>,
    pub after_cursor: Option<String>,
    pub include_full_content: bool,
    pub conversation_context_only: bool,
    pub refresh: Option<bool>,
    pub navigation_only: Option<bool>,
    pub interaction_history_only: Option<bool>,
    pub reconcile_client_user_message_ids: Option<Vec<String>>,
    pub transcript_protocol_version: Option<i64>,
    pub transcript_transfer: Option<TranscriptTransferRequest>,
}

/// `ProjectSessionScope`.
#[derive(Clone)]
pub struct ProjectSessionRequest {
    pub project_id: String,
    pub issue_id: String,
}

/// Shared Pydantic fields before address normalization.
pub(super) struct TaskAddress {
    pub device_id: String,
    pub workspace_path: Option<String>,
    pub task_id: String,
    pub runtime_handle: Option<Value>,
}

pub(super) fn decode_task_address(
    object: &Map<String, Value>,
    errors: &mut Vec<Value>,
) -> Option<TaskAddress> {
    let device_id = required_nonempty(object, "deviceId", &["deviceId", "device_id"], errors);
    let workspace_path = optional_string_field(
        object,
        "workspacePath",
        &["workspacePath", "workspace_path"],
        errors,
    );
    let local_task_id = required_nonempty(
        object,
        "taskId",
        &["taskId", "localTaskId", "local_task_id"],
        errors,
    );
    let runtime_handle = optional_object_field(
        object,
        "runtimeHandle",
        &["runtimeHandle", "runtime_handle"],
        errors,
    );

    Some(TaskAddress {
        device_id: device_id?,
        workspace_path: workspace_path?,
        task_id: local_task_id?,
        runtime_handle: runtime_handle?,
    })
}

impl TranscriptRequest {
    /// Decode and validate the request body; any failure renders the
    /// application's 422 body.
    pub fn validated(body: &Value) -> Result<Self, FastApiError> {
        Self::decode(body).map_err(validation_error)
    }

    fn decode(body: &Value) -> Result<Self, Vec<Value>> {
        let Value::Object(object) = body else {
            return Err(vec![pydantic_error(
                "model_attributes_type",
                &["body"],
                "Input should be a valid dictionary or object to extract fields from",
                body,
                None,
            )]);
        };
        let mut errors = Vec::new();
        let address = decode_task_address(object, &mut errors);
        // A task address can carry a stale threadId. Only an explicit view selects a thread.
        let thread_view_id = optional_string_field(
            object,
            "threadViewId",
            &["threadViewId", "thread_view_id"],
            &mut errors,
        );
        let limit = optional_bounded_int(object, "limit", 1, 200, &mut errors);
        let project_session = optional_project_session(object, &mut errors);
        let before_cursor = optional_string_field(
            object,
            "beforeCursor",
            &["beforeCursor", "before_cursor"],
            &mut errors,
        );
        let after_cursor = optional_string_field(
            object,
            "afterCursor",
            &["afterCursor", "after_cursor"],
            &mut errors,
        );
        let include_full_content = bool_field(
            object,
            "includeFullContent",
            &["includeFullContent", "include_full_content"],
            &mut errors,
        );
        let conversation_context_only = bool_field(
            object,
            "conversationContextOnly",
            &["conversationContextOnly", "conversation_context_only"],
            &mut errors,
        );
        let refresh = optional_bool_field(object, "refresh", &["refresh"], &mut errors);
        let navigation_only = optional_bool_field(
            object,
            "navigationOnly",
            &["navigationOnly", "navigation_only"],
            &mut errors,
        );
        let interaction_history_only = optional_bool_field(
            object,
            "interactionHistoryOnly",
            &["interactionHistoryOnly", "interaction_history_only"],
            &mut errors,
        );
        let reconcile_client_user_message_ids = optional_string_list(
            object,
            "reconcileClientUserMessageIds",
            &[
                "reconcileClientUserMessageIds",
                "reconcile_client_user_message_ids",
            ],
            &mut errors,
        );
        let transcript_protocol_version = optional_strict_int(
            object,
            "transcriptProtocolVersion",
            &["transcriptProtocolVersion", "transcript_protocol_version"],
            1,
            2,
            &mut errors,
        );
        let transcript_transfer = optional_transcript_transfer(object, &mut errors);
        // `validate_transcript_transfer`: a continuation offset requires protocol 2.
        if errors.is_empty()
            && matches!(&transcript_transfer, Some(Some(_)))
            && !matches!(&transcript_protocol_version, Some(Some(2)))
        {
            errors.push(pydantic_error(
                "value_error",
                &["body"],
                "Value error, Transcript transfer requires protocol 2",
                body,
                None,
            ));
        }
        match (
            address,
            project_session,
            include_full_content,
            conversation_context_only,
        ) {
            (Some(address), Some(project_session), Some(include), Some(only))
                if errors.is_empty() =>
            {
                Ok(Self {
                    device_id: address.device_id,
                    workspace_path: address.workspace_path,
                    local_task_id: address.task_id,
                    thread_view_id: thread_view_id.flatten(),
                    runtime_handle: address.runtime_handle,
                    limit: limit.flatten(),
                    project_session,
                    before_cursor: before_cursor.flatten(),
                    after_cursor: after_cursor.flatten(),
                    include_full_content: include,
                    conversation_context_only: only,
                    refresh: refresh.flatten(),
                    navigation_only: navigation_only.flatten(),
                    interaction_history_only: interaction_history_only.flatten(),
                    reconcile_client_user_message_ids: reconcile_client_user_message_ids.flatten(),
                    transcript_protocol_version: transcript_protocol_version.flatten(),
                    transcript_transfer: transcript_transfer.flatten(),
                })
            }
            _ => Err(errors),
        }
    }
}

/// Look up an alias list then the snake_case field name.
fn field<'a>(object: &'a Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| object.get(*name))
}

pub(super) fn required_nonempty(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    errors: &mut Vec<Value>,
) -> Option<String> {
    let Some(value) = field(object, names) else {
        errors.push(pydantic_error(
            "missing",
            &["body", alias],
            "Field required",
            &Value::Object(object.clone()),
            None,
        ));
        return None;
    };
    match value {
        Value::String(text) if text.is_empty() => {
            errors.push(pydantic_error(
                "string_too_short",
                &["body", alias],
                "String should have at least 1 character",
                value,
                Some(json!({"min_length": 1})),
            ));
            None
        }
        Value::String(text) => Some(text.clone()),
        other => {
            errors.push(pydantic_error(
                "string_type",
                &["body", alias],
                "Input should be a valid string",
                other,
                None,
            ));
            None
        }
    }
}

pub(super) fn optional_string_field(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    errors: &mut Vec<Value>,
) -> Option<Option<String>> {
    match field(object, names) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        Some(other) => {
            errors.push(pydantic_error(
                "string_type",
                &["body", alias],
                "Input should be a valid string",
                other,
                None,
            ));
            None
        }
    }
}

fn optional_object_field(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    errors: &mut Vec<Value>,
) -> Option<Option<Value>> {
    match field(object, names) {
        None | Some(Value::Null) => Some(None),
        Some(value @ Value::Object(_)) => Some(Some(value.clone())),
        Some(other) => {
            errors.push(pydantic_error(
                "dict_type",
                &["body", alias],
                "Input should be a valid dictionary",
                other,
                None,
            ));
            None
        }
    }
}

fn optional_bounded_int(
    object: &Map<String, Value>,
    field_name: &str,
    minimum: i64,
    maximum: i64,
    errors: &mut Vec<Value>,
) -> Option<Option<i64>> {
    match object.get(field_name) {
        None | Some(Value::Null) => Some(None),
        Some(Value::Number(number)) => {
            let Some(value) = number.as_i64() else {
                errors.push(pydantic_error(
                    "int_type",
                    &["body", field_name],
                    "Input should be a valid integer",
                    &Value::Number(number.clone()),
                    None,
                ));
                return None;
            };
            if value < minimum {
                errors.push(pydantic_error(
                    "greater_than_equal",
                    &["body", field_name],
                    &format!("Input should be greater than or equal to {minimum}"),
                    &Value::Number(number.clone()),
                    Some(json!({"ge": minimum})),
                ));
                return None;
            }
            if value > maximum {
                errors.push(pydantic_error(
                    "less_than_equal",
                    &["body", field_name],
                    &format!("Input should be less than or equal to {maximum}"),
                    &Value::Number(number.clone()),
                    Some(json!({"le": maximum})),
                ));
                return None;
            }
            Some(Some(value))
        }
        Some(other) => {
            errors.push(pydantic_error(
                "int_type",
                &["body", field_name],
                "Input should be a valid integer",
                other,
                None,
            ));
            None
        }
    }
}

fn optional_project_session(
    object: &Map<String, Value>,
    errors: &mut Vec<Value>,
) -> Option<Option<ProjectSessionRequest>> {
    let Some(value) = object.get("projectSession") else {
        return Some(None);
    };
    if value.is_null() {
        return Some(None);
    }
    let Some(scope) = value.as_object() else {
        errors.push(pydantic_error(
            "dict_type",
            &["body", "projectSession"],
            "Input should be a valid dictionary",
            value,
            None,
        ));
        return None;
    };
    let project_id = required_nonempty(scope, "projectId", &["projectId", "project_id"], errors);
    let issue_id = required_nonempty(scope, "issueId", &["issueId", "issue_id"], errors);
    Some(match (project_id, issue_id) {
        (Some(project_id), Some(issue_id)) => Some(ProjectSessionRequest {
            project_id,
            issue_id,
        }),
        _ => None,
    })
}

pub(super) fn bool_field(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    errors: &mut Vec<Value>,
) -> Option<bool> {
    match field(object, names) {
        None => Some(false),
        Some(Value::Bool(value)) => Some(*value),
        Some(other) => {
            errors.push(pydantic_error(
                "bool_type",
                &["body", alias],
                "Input should be a valid boolean",
                other,
                None,
            ));
            None
        }
    }
}

fn optional_bool_field(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    errors: &mut Vec<Value>,
) -> Option<Option<bool>> {
    match field(object, names) {
        None | Some(Value::Null) => Some(None),
        Some(Value::Bool(value)) => Some(Some(*value)),
        Some(other) => {
            errors.push(pydantic_error(
                "bool_type",
                &["body", alias],
                "Input should be a valid boolean",
                other,
                None,
            ));
            None
        }
    }
}

fn optional_string_list(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    errors: &mut Vec<Value>,
) -> Option<Option<Vec<String>>> {
    match field(object, names) {
        None | Some(Value::Null) => Some(None),
        Some(Value::Array(items)) => {
            let mut values = Vec::with_capacity(items.len());
            for item in items {
                if let Value::String(value) = item {
                    values.push(value.clone());
                } else {
                    errors.push(pydantic_error(
                        "string_type",
                        &["body", alias],
                        "Input should be a valid string",
                        item,
                        None,
                    ));
                    return None;
                }
            }
            Some(Some(values))
        }
        Some(other) => {
            errors.push(pydantic_error(
                "list_type",
                &["body", alias],
                "Input should be a valid list",
                other,
                None,
            ));
            None
        }
    }
}

/// `Optional[int]` with `strict=True`: JSON integers only, no coercion.
fn optional_strict_int(
    object: &Map<String, Value>,
    alias: &str,
    names: &[&str],
    minimum: i64,
    maximum: i64,
    errors: &mut Vec<Value>,
) -> Option<Option<i64>> {
    match field(object, names) {
        None | Some(Value::Null) => Some(None),
        Some(Value::Number(number)) => {
            let Some(value) = number.as_i64() else {
                errors.push(pydantic_error(
                    "int_type",
                    &["body", alias],
                    "Input should be a valid integer",
                    &Value::Number(number.clone()),
                    None,
                ));
                return None;
            };
            if value < minimum {
                errors.push(pydantic_error(
                    "greater_than_equal",
                    &["body", alias],
                    &format!("Input should be greater than or equal to {minimum}"),
                    &Value::Number(number.clone()),
                    Some(json!({"ge": minimum})),
                ));
                return None;
            }
            if value > maximum {
                errors.push(pydantic_error(
                    "less_than_equal",
                    &["body", alias],
                    &format!("Input should be less than or equal to {maximum}"),
                    &Value::Number(number.clone()),
                    Some(json!({"le": maximum})),
                ));
                return None;
            }
            Some(Some(value))
        }
        Some(other) => {
            errors.push(pydantic_error(
                "int_type",
                &["body", alias],
                "Input should be a valid integer",
                other,
                None,
            ));
            None
        }
    }
}

fn optional_transcript_transfer(
    object: &Map<String, Value>,
    errors: &mut Vec<Value>,
) -> Option<Option<TranscriptTransferRequest>> {
    let Some(value) = object.get("transcriptTransfer") else {
        return Some(None);
    };
    if value.is_null() {
        return Some(None);
    }
    let Some(scope) = value.as_object() else {
        errors.push(pydantic_error(
            "dict_type",
            &["body", "transcriptTransfer"],
            "Input should be a valid dictionary",
            value,
            None,
        ));
        return None;
    };
    let snapshot_id = transfer_snapshot_id(scope, errors);
    let offset = transfer_offset(scope, errors);
    Some(match (snapshot_id, offset) {
        (Some(snapshot_id), Some(offset)) => Some(TranscriptTransferRequest {
            snapshot_id,
            offset,
        }),
        _ => None,
    })
}

/// `snapshotId`: `^[a-f0-9]{64}$`.
fn transfer_snapshot_id(scope: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    match scope.get("snapshotId") {
        None => {
            errors.push(pydantic_error(
                "missing",
                &["body", "transcriptTransfer", "snapshotId"],
                "Field required",
                &Value::Object(scope.clone()),
                None,
            ));
            None
        }
        Some(Value::String(text))
            if text.len() == 64
                && text
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) =>
        {
            Some(text.clone())
        }
        Some(other) => {
            errors.push(pydantic_error(
                "string_pattern_mismatch",
                &["body", "transcriptTransfer", "snapshotId"],
                "String should match pattern '^[a-f0-9]{64}$'",
                other,
                Some(json!({"pattern": "^[a-f0-9]{64}$"})),
            ));
            None
        }
    }
}

/// `offset`: an integer greater than zero and a multiple of the chunk size.
fn transfer_offset(scope: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<i64> {
    let Some(value) = scope.get("offset") else {
        errors.push(pydantic_error(
            "missing",
            &["body", "transcriptTransfer", "offset"],
            "Field required",
            &Value::Object(scope.clone()),
            None,
        ));
        return None;
    };
    let Some(offset) = value.as_i64() else {
        errors.push(pydantic_error(
            "int_type",
            &["body", "transcriptTransfer", "offset"],
            "Input should be a valid integer",
            value,
            None,
        ));
        return None;
    };
    if offset <= 0 {
        errors.push(pydantic_error(
            "greater_than",
            &["body", "transcriptTransfer", "offset"],
            "Input should be greater than 0",
            value,
            Some(json!({"gt": 0})),
        ));
        return None;
    }
    if offset % TRANSCRIPT_CHUNK_BYTES != 0 {
        errors.push(pydantic_error(
            "multiple_of",
            &["body", "transcriptTransfer", "offset"],
            &format!("Input should be a multiple of {TRANSCRIPT_CHUNK_BYTES}"),
            value,
            Some(json!({"multiple_of": TRANSCRIPT_CHUNK_BYTES})),
        ));
        return None;
    }
    Some(offset)
}

/// One pydantic `ValidationError.errors()` entry.
pub(super) fn pydantic_error(
    kind: &str,
    location: &[&str],
    message: &str,
    input: &Value,
    ctx: Option<Value>,
) -> Value {
    let mut entry = json!({
        "type": kind,
        "loc": location,
        "msg": message,
        "input": input,
        "url": format!("https://errors.pydantic.dev/2.12/v/{kind}"),
    });
    if let Some(ctx) = ctx {
        entry["ctx"] = ctx;
    }
    entry
}

/// The application's `validation_exception_handler` 422 body.
fn validation_error(errors: Vec<Value>) -> FastApiError {
    FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({
            "error_code": 422,
            "detail": VALIDATION_FAILED,
            "errors": errors,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Value {
        json!({
            "deviceId": "device-1",
            "taskId": "runtime-1",
            "limit": 20,
            "projectSession": {"projectId": "42", "issueId": "ISSUE-1"},
        })
    }

    #[test]
    fn request_validation_accepts_the_recorded_shape() {
        let request = TranscriptRequest::validated(&body()).expect("valid request");
        assert_eq!(request.device_id, "device-1");
        assert_eq!(request.local_task_id, "runtime-1");
        assert_eq!(request.limit, Some(20));
        let scope = request.project_session.expect("scope");
        assert_eq!(scope.project_id, "42");
        assert_eq!(scope.issue_id, "ISSUE-1");
    }

    #[test]
    fn request_validation_accepts_snake_case_and_task_alias() {
        let request = TranscriptRequest::validated(&json!({
            "device_id": "device-1",
            "localTaskId": "runtime-1",
        }))
        .expect("valid request");
        assert_eq!(request.local_task_id, "runtime-1");
        assert!(request.project_session.is_none());
    }

    #[test]
    fn request_validation_rejects_missing_and_out_of_range_values() {
        assert!(TranscriptRequest::validated(&json!({"taskId": "runtime-1"})).is_err());
        assert!(TranscriptRequest::validated(&json!({"deviceId": "", "taskId": "t"})).is_err());
        assert!(
            TranscriptRequest::validated(&json!({"deviceId": "d", "taskId": "t", "limit": 0}))
                .is_err()
        );
        assert!(
            TranscriptRequest::validated(&json!({"deviceId": "d", "taskId": "t", "limit": 201}))
                .is_err()
        );
        assert!(
            TranscriptRequest::validated(
                &json!({"deviceId": "d", "taskId": "t", "projectSession": {"projectId": ""}})
            )
            .is_err()
        );
    }

    #[test]
    fn interaction_history_flag_preserves_explicit_false() {
        for (field, flag) in [
            ("interactionHistoryOnly", true),
            ("interaction_history_only", false),
        ] {
            let mut input = body();
            input[field] = json!(flag);
            let request = TranscriptRequest::validated(&input).unwrap();
            let payload = transcript_payload(&request, &normalized_address(&request));
            assert_eq!(payload["interactionHistoryOnly"], flag);
        }
    }

    #[test]
    fn payload_omits_false_and_empty_flags() {
        let request = TranscriptRequest::validated(&body()).expect("valid request");
        let payload = transcript_payload(&request, &normalized_address(&request));
        assert_eq!(
            payload,
            json!({"deviceId": "device-1", "taskId": "runtime-1", "limit": 20})
        );
    }

    #[test]
    fn payload_includes_paging_flags_and_the_safe_runtime_handle() {
        let request = TranscriptRequest::validated(&json!({
            "deviceId": "device-1",
            "taskId": " runtime-1 ",
            "workspacePath": "/work/project/",
            "runtimeHandle": {
                "modelSelection": {"modelName": "gpt"},
                "wegentTeam": {"id": 7},
            },
            "beforeCursor": "offset:3",
            "afterCursor": "",
            "includeFullContent": true,
            "conversationContextOnly": true,
        }))
        .expect("valid request");
        let payload = transcript_payload(&request, &normalized_address(&request));
        assert_eq!(
            payload,
            json!({
                "deviceId": "device-1",
                "workspacePath": "/work/project",
                "taskId": "runtime-1",
                "runtimeHandle": {"wegentTeam": {"id": 7}},
                "beforeCursor": "offset:3",
                "includeFullContent": true,
                "conversationContextOnly": true,
            })
        );
    }

    #[test]
    fn payload_carries_the_recorded_protocol_and_transfer_continuation() {
        let request = TranscriptRequest::validated(&json!({
            "deviceId": "app-record-274348",
            "taskId": "01a21264",
            "threadId": "previous-thread",
            "workspacePath": "/Users/example/workspace/sample-project",
            "limit": 5,
            "transcriptProtocolVersion": 2,
            "transcriptTransfer": {
                "snapshotId": "dc7576a3e54a88c26111e1c39d56446778cea700c2b5aac856d624785e1b7129",
                "offset": 368640,
            },
        }))
        .expect("valid request");
        assert_eq!(request.transcript_protocol_version, Some(2));
        let payload = transcript_payload(&request, &normalized_address(&request));
        assert_eq!(
            payload,
            json!({
                "deviceId": "app-record-274348",
                "workspacePath": "/Users/example/workspace/sample-project",
                "taskId": "01a21264",
                "limit": 5,
                "transcriptProtocolVersion": 2,
                "transcriptTransfer": {
                    "snapshotId": "dc7576a3e54a88c26111e1c39d56446778cea700c2b5aac856d624785e1b7129",
                    "offset": 368640,
                },
            })
        );
    }

    #[test]
    fn payload_forwards_explicit_thread_id_for_owned_device_subagent_view() {
        let request = TranscriptRequest::validated(&json!({
            "deviceId": "app-record-274348",
            "taskId": "parent-task",
            "threadId": "previous-thread",
            "thread_view_id": "subagent-thread-1",
            "includeFullContent": true,
            "transcriptProtocolVersion": 2,
        }))
        .expect("valid request");
        assert_eq!(request.thread_view_id.as_deref(), Some("subagent-thread-1"));
        let payload = transcript_payload(&request, &normalized_address(&request));
        assert_eq!(payload["threadId"], json!("subagent-thread-1"));
    }

    #[test]
    fn payload_omits_caller_thread_id_for_project_session_scope() {
        let request = TranscriptRequest::validated(&json!({
            "deviceId": "app-record-274348",
            "taskId": "bound-task",
            "threadViewId": "unrelated-thread",
            "projectSession": {
                "projectId": "proj-1",
                "issueId": "issue-1",
            },
        }))
        .expect("valid request");
        let payload = transcript_payload(&request, &normalized_address(&request));
        assert!(payload.get("threadId").is_none());
    }

    #[test]
    fn transfer_continuation_requires_protocol_two() {
        assert!(
            TranscriptRequest::validated(&json!({
                "deviceId": "d",
                "taskId": "t",
                "transcriptTransfer": {"snapshotId": "a".repeat(64), "offset": 368640},
            }))
            .is_err()
        );
        assert!(
            TranscriptRequest::validated(&json!({
                "deviceId": "d",
                "taskId": "t",
                "transcriptProtocolVersion": 2,
                "transcriptTransfer": {"snapshotId": "a".repeat(64), "offset": 1},
            }))
            .is_err()
        );
    }
}
