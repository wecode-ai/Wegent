// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Wework runtime dispatch: the direct ExecutionRequest, the model catalog
//! execution config, `runtime.tasks.get`/`send`, and device readiness
//! (`app/services/wework_api/service.py`, `native.py`,
//! `runtime_work_service.py:1441+`).
use brz_http_server::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::models::ModelSelection;
use super::models::{base_cloud_model_config, cloud_model_config};
use super::{RUNTIME_EXECUTION_ID_BASE, RUNTIME_EXECUTION_ID_SPAN, WeworkResponseCreate};
use crate::auth::UserRow;
use crate::background_jobs::project::runtime_rpc;
use crate::device_identity::resolve_runtime_route_identity;
use crate::http_compat::FastApiError;
use crate::state::AppState;

fn runtime_execution_ids() -> (i64, i64) {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes).expect("OS randomness is available");
    let value = u64::from_le_bytes(bytes) % RUNTIME_EXECUTION_ID_SPAN;
    let base = RUNTIME_EXECUTION_ID_BASE + value as i64;
    (base, base + 1)
}

/// `_runtime_task_title`: the first line, capped at 80 characters.
pub(super) fn runtime_task_title(body: &WeworkResponseCreate) -> String {
    if let Some(title) = body
        .execution
        .as_ref()
        .and_then(|execution| execution.title.as_deref())
    {
        return title.to_string();
    }
    let title: String = body
        .input_text()
        .trim()
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(80)
        .collect();
    if title.is_empty() {
        "Untitled runtime task".to_string()
    } else {
        title
    }
}

#[path = "materialize.rs"]
mod materialize;

/// Build the direct executor request shared by local and cloud-backed turns.
#[allow(clippy::too_many_arguments)]
pub(super) async fn execution_request(
    state: &AppState,
    user_id: i64,
    task_id: &str,
    device_id: &str,
    message: &str,
    title: &str,
    client_user_message_id: &str,
    selection: Option<&ModelSelection>,
    attachment_ids: &[i64],
) -> Result<Value, FastApiError> {
    compile_execution(
        state,
        user_row(state, user_id).await?,
        task_id,
        device_id,
        message,
        title,
        client_user_message_id,
        selection,
        attachment_ids,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn compile_execution(
    state: &AppState,
    user: UserRow,
    task_id: &str,
    device_id: &str,
    message: &str,
    title: &str,
    client_user_message_id: &str,
    selection: Option<&ModelSelection>,
    attachment_ids: &[i64],
    personal_control: bool,
) -> Result<Value, FastApiError> {
    let user_id = i64::from(user.id);
    let attachments =
        wegent_runtime_work::ContinuationCompiler::attachments(state, user_id, attachment_ids)
            .await?;
    let (generated_task_id, subtask_id) = {
        let base = runtime_execution_ids().0.to_string();
        let base = base.parse::<i64>().map_err(|_| FastApiError::internal())?;
        (
            base,
            base.checked_add(1).ok_or_else(FastApiError::internal)?,
        )
    };
    let task_id_value = if task_id.is_empty() {
        generated_task_id.to_string()
    } else {
        task_id.to_string()
    };
    let sign_runtime = |claims: Value| {
        crate::wework_auth_tokens::sign_ordered_jwt(
            &state.auth.jwt_key,
            &state.auth.algorithm,
            &claims.to_string(),
        )
    };
    let issued = chrono::Utc::now().timestamp();
    let mut claims = json!({
        "task_id": 0, "subtask_id": 0, "user_id": user_id,
        "user_name": user.user_name, "dispatch_id": null,
        "dispatch_role": null, "manager_agent_id": null,
        "exp": issued + 86400, "type": "task_token"
    });
    if personal_control {
        claims["personal_runtime_control"] = Value::Bool(true);
    }
    let auth_token = sign_runtime(claims)?;
    let now = chrono::Utc::now().timestamp();
    let ttl = crate::config::env_or_dotenv("SKILL_IDENTITY_TOKEN_EXPIRE_MINUTES")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(14_400);
    let skill_claims = json!({
        "type": "skill_identity",
        "user_id": user.id,
        "user_name": user.user_name,
        "runtime_type": "executor",
        "runtime_name": format!("wework-runtime-{task_id_value}"),
        "iat": now,
        "exp": now + ttl * 60,
    });
    let skill_identity_token = sign_runtime(skill_claims)?;
    let model_config = match selection {
        Some(selection) => cloud_model_config(state, user_id, selection).await?,
        None => json!({}),
    };
    let reasoning_config = model_config
        .get("reasoning")
        .cloned()
        .unwrap_or(Value::Null);
    // Built field-by-field: a single `json!` literal of this size exceeds the
    // macro recursion limit.
    let mut object = Map::new();
    macro_rules! set {
        ($($key:literal => $value:expr),* $(,)?) => {
            $(object.insert($key.to_string(), $value);)*
        };
    }
    set! {
        "task_id" => json!(task_id_value),
        "subtask_id" => json!(subtask_id),
        "subtask_next_id" => json!(null),
        "team_id" => json!(0),
        "team_name" => json!("Wework"),
        "team_namespace" => json!("default"),
        "team_owner" => json!({}),
        "subtask_title" => json!(format!("{title} - Assistant")),
        "task_title" => json!(title),
        "user" => json!({"id": user.id, "name": user.user_name, "user_name": user.user_name, "email": user.email.clone().unwrap_or_default()}),
        "user_id" => json!(user_id),
        "user_name" => json!(user.user_name),
        "bot" => json!([]),
        "bot_name" => json!(""),
        "bot_namespace" => json!("wework"),
        "model_config" => json!(model_config),
        "prompt" => json!(message),
        "kb_meta_prompt" => json!(""),
        "enable_tools" => json!(true),
        "enable_web_search" => json!(false),
        "enable_clarification" => json!(false),
        "enable_deep_thinking" => json!(false),
        "enable_tool_output_guard" => json!(true),
        "search_engine" => json!(null),
        "skill_names" => json!([]),
        "skill_configs" => json!([]),
        "preload_skills" => json!([]),
        "user_selected_skills" => json!([]),
        "skills" => json!([]),
        "skill_refs" => json!({}),
        "preload_skill_refs" => json!({}),
        "mcp_servers" => json!([]),
        "knowledge_base_ids" => json!(null),
        "document_ids" => json!(null),
        "knowledge_base_scopes" => json!([]),
        "external_knowledge_refs" => json!(null),
        "selected_knowledge_prompt" => json!(""),
        "provider_native_knowledge" => json!(false),
        "is_user_selected_kb" => json!(true),
        "kb_tool_access_mode" => json!("full"),
        "workspace" => json!({"project": {"project_id": null, "workspace_source": "local_path", "execution_target_type": "local", "device_id": device_id}}),
        "project_id" => json!(null),
        "standalone_chat_workspace" => json!(true),
        "workspace_source" => json!("local_path"),
        "project_workspace_path" => json!(null),
        "execution_target_type" => json!("local"),
        "device_id" => json!(device_id),
        "runtime_project_key" => json!(null),
        "runtime_project_name" => json!(null),
        "runtime_workspace_roots" => json!([]),
        "project_plugin_ids" => json!([]),
        "git_domain" => json!(null),
        "git_repo" => json!(null),
        "git_repo_id" => json!(null),
        "branch_name" => json!(null),
        "git_url" => json!(null),
        "git_auth_transport" => json!("none"),
        "message_id" => json!(null),
        "user_message_id" => json!(null),
        "user_subtask_id" => json!(null),
        "is_group_chat" => json!(false),
        "history_limit" => json!(null),
        "stateless" => json!(false),
        "new_session" => json!(true),
        "ephemeral" => json!(false),
        "fork_runtime" => json!(null),
        "inherited_sessions" => json!([]),
        "legacy_session_bindings" => json!([]),
        "collaboration_model" => json!("single"),
        "mode" => json!("code"),
        "request_id" => json!(""),
        "client_user_message_id" => json!(client_user_message_id),
        "contexts" => json!([]),
        "history" => json!([]),
        "interactive_form_answer" => json!(null),
        "auth_token" => json!(auth_token),
        "skill_identity_token" => json!(skill_identity_token),
        "backend_url" => json!(""),
        "attachments" => json!(attachments),
        "is_subscription" => json!(false),
        "system_mcp_config" => json!(null),
        "task_data" => json!(null),
        "extra_tools" => json!([]),
        "timezone" => json!("Asia/Shanghai"),
        "status" => json!(null),
        "progress" => json!(null),
        "type" => json!(null),
        "task_mode" => json!("code"),
        "executor_name" => json!(null),
        "executor_namespace" => json!(null),
        "executor_image" => json!(null),
        "executor_type" => json!(null),
        "callback_url" => json!(null),
        "validation_params" => json!(null),
        "sandbox_metadata" => json!(null),
        "runtime_permission_profile" => json!(":danger-full-access"),
        "runtime_executable_path" => json!(null),
        "claude_permission_mode" => json!(null),
        "cloud_project_id" => json!(null),
        "origin" => json!(null),
        "reasoning_config" => json!(reasoning_config),
        "skip_git_clone" => json!(false),
        "created_at" => json!(null),
        "updated_at" => json!(null),
        "trace_context" => json!(null),
    }
    Ok(Value::Object(object))
}

/// `_runtime_task_create_payload` for the direct Wework path.
pub(super) async fn create_payload(
    state: &AppState,
    user_id: i64,
    body: &WeworkResponseCreate,
    device_id: &str,
    task_id: &str,
    client_user_message_id: &str,
    selection: &ModelSelection,
) -> Result<Value, FastApiError> {
    let message = body.input_text();
    let title = runtime_task_title(body);
    let execution = execution_request(
        state,
        user_id,
        task_id,
        device_id,
        &message,
        &title,
        client_user_message_id,
        Some(selection),
        &[],
    )
    .await?;
    Ok(assemble_create_payload(
        execution,
        &message,
        &title,
        task_id,
        client_user_message_id,
        selection,
    ))
}

/// The `_runtime_task_create_payload` wire object, split from the token and
/// catalog work so its shape is directly testable.
pub(super) fn assemble_create_payload(
    execution: Value,
    message: &str,
    title: &str,
    task_id: &str,
    client_user_message_id: &str,
    selection: &ModelSelection,
) -> Value {
    task_payload(
        execution,
        message,
        title,
        task_id,
        client_user_message_id,
        selection.to_value(),
    )
}

pub(crate) fn task_payload(
    execution: Value,
    message: &str,
    title: &str,
    task_id: &str,
    client_user_message_id: &str,
    selection: Value,
) -> Value {
    json!({
        "runtime": "codex",
        "message": message,
        "title": title,
        "executionRequest": execution,
        "taskId": task_id,
        "clientUserMessageId": client_user_message_id,
        "standaloneChatWorkspace": true,
        "modelId": selection["modelName"],
        "modelType": selection["modelType"],
        "modelOptions": selection["options"],
        "modelSelection": selection,
    })
}

/// `_decode`: `<prefix>` + base64url(JSON array) of `count` non-empty strings.

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RuntimeTaskSummary {
    #[serde(alias = "localTaskId", alias = "local_task_id")]
    pub(super) task_id: String,
    #[serde(default)]
    pub(super) workspace_path: String,
    #[serde(default)]
    pub(super) runtime: String,
    #[serde(default)]
    pub(super) running: bool,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    turn_status: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    model_selection: Option<Value>,
    #[serde(default)]
    pub(super) runtime_handle: Option<Value>,
}

/// `native.find_conversation`: one owned task read on the device runtime.
pub(super) async fn find_conversation(
    state: &AppState,
    user_id: i64,
    device_id: &str,
    task_id: &str,
) -> Result<RuntimeTaskSummary, FastApiError> {
    let result = runtime_rpc::call(
        state,
        user_id,
        device_id,
        "runtime.tasks.get",
        json!({"taskId": task_id}),
        std::time::Duration::from_secs(120),
    )
    .await
    .map_err(|error| {
        tracing::error!(?error, "wework runtime task lookup failed");
        FastApiError::detail(StatusCode::BAD_GATEWAY, error.to_string())
    })?;
    if result.get("success") != Some(&Value::Bool(true)) {
        let code = result
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("runtime_task_lookup_failed");
        let status = if code == "task_not_found" {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_GATEWAY
        };
        return Err(FastApiError::detail(
            status,
            result
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Task lookup failed")
                .to_string(),
        ));
    }
    let task: RuntimeTaskSummary = serde_json::from_value(
        result.get("task").cloned().unwrap_or(Value::Null),
    )
    .map_err(|_| {
        FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Runtime returned invalid task metadata",
        )
    })?;
    if task.task_id != task_id {
        return Err(FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Runtime returned a different task identity",
        ));
    }
    Ok(task)
}

/// `_merge_selection_options`: the previous turn's options under the new ones.
pub(super) fn merged_selection(
    previous: Option<&Value>,
    selection: &ModelSelection,
) -> ModelSelection {
    let mut options = previous
        .and_then(|selection| selection.get("options"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (key, value) in &selection.options {
        options.insert(key.clone(), value.clone());
    }
    ModelSelection {
        model_name: selection.model_name.clone(),
        model_type: selection.model_type.clone(),
        options,
        from_persisted: selection.from_persisted,
    }
}

/// `service._dispatch` for an existing conversation: `runtime.tasks.send`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn send_message(
    state: &AppState,
    user_id: i64,
    device_id: &str,
    task_id: &str,
    workspace_path: &str,
    message: &str,
    client_user_message_id: &str,
    title: &str,
    selection: &ModelSelection,
) -> Result<(), FastApiError> {
    // `send_runtime_message` checks the owned device and refreshes the
    // DeviceWorkspace mapping before compiling the execution request.
    ensure_owned_device(state, user_id, device_id).await?;
    touch_workspace_mapping(state, user_id, device_id, workspace_path).await?;
    let mut execution = execution_request(
        state,
        user_id,
        task_id,
        device_id,
        message,
        title,
        client_user_message_id,
        Some(selection),
        &[],
    )
    .await?;
    bind_workspace(&mut execution, workspace_path, device_id);
    let payload = json!({
        "deviceId": device_id,
        "workspacePath": workspace_path,
        "taskId": task_id,
        "message": message,
        "clientUserMessageId": client_user_message_id,
        "createdAt": chrono::Utc::now().timestamp_millis(),
        "executionRequest": execution,
        "modelSelection": selection.to_value(),
    });
    let result = runtime_rpc::call(
        state,
        user_id,
        device_id,
        "runtime.tasks.send",
        payload,
        std::time::Duration::from_secs(120),
    )
    .await
    .map_err(|error| {
        tracing::error!(?error, "wework runtime send failed");
        FastApiError::detail(StatusCode::BAD_GATEWAY, error.to_string())
    })?;
    if result.get("success") == Some(&Value::Bool(false))
        || result.get("accepted") == Some(&Value::Bool(false))
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            result
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Runtime rejected the task")
                .to_string(),
        ));
    }
    Ok(())
}

/// Read the response owner for the runtime execution request.
pub(super) async fn user_row(state: &AppState, user_id: i64) -> Result<UserRow, FastApiError> {
    state
        .mysql
        .fetch_one(
            &crate::user_reader::USER_BY_ID_QUERY.replacen('?', &user_id.to_string(), 1),
            (),
        )
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework user read failed");
            FastApiError::internal()
        })
}

/// `runtime_work_service._touch_workspace_mapping` →
/// `touch_device_workspace_kind`: on send, refresh the existing
/// `DeviceWorkspace` Kind's `status.lastSeenAt`. A missing mapping is a plain
/// SELECT with no write.
pub(crate) async fn touch_workspace_mapping(
    state: &AppState,
    user_id: i64,
    device_id: &str,
    workspace_path: &str,
) -> Result<(), FastApiError> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let normalized = if trimmed == "/" {
        "/"
    } else {
        let stripped = trimmed.trim_end_matches('/');
        if stripped.is_empty() { "/" } else { stripped }
    };
    let path_hash = hex_sha256(normalized.as_bytes());
    let name = format!(
        "device-workspace-{}",
        &hex_sha256(format!("{}:{}", device_id.trim(), path_hash).as_bytes())[..32]
    );
    let row: Option<brz_mysql::MysqlRow> = state
        .mysql
        .fetch_optional(
            "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
             kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \nFROM kinds \n\
             WHERE kinds.user_id = ? AND kinds.kind = 'DeviceWorkspace' \
             AND kinds.namespace = 'runtime-work' AND kinds.name = ? \
             AND kinds.is_active = 1 \n LIMIT 1",
            (user_id, name.as_str()),
        )
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework workspace mapping read failed");
            FastApiError::internal()
        })?;
    let Some(row) = row else {
        return Ok(());
    };
    let id: i64 = row.get_required("kinds_id").map_err(|error| {
        tracing::error!(?error, "wework workspace mapping id decode failed");
        FastApiError::internal()
    })?;
    let mut document: Value = row
        .get_required::<brz_mysql::Json<Value>>("kinds_json")
        .map(|json| json.0)
        .unwrap_or_else(|_| json!({}));
    if !document.is_object() {
        document = json!({});
    }
    let status = document
        .get_mut("status")
        .and_then(Value::as_object_mut)
        .cloned()
        .unwrap_or_default();
    let mut status = status;
    status.insert(
        "lastSeenAt".to_string(),
        json!(
            chrono::Utc::now()
                .format("%Y-%m-%dT%H:%M:%S+00:00")
                .to_string()
        ),
    );
    document["status"] = Value::Object(status);
    let updated_at = chrono::Utc::now()
        .naive_utc()
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string();
    state
        .mysql
        .execute(
            "UPDATE kinds SET json=?, updated_at=? WHERE kinds.id = ?",
            (
                crate::internal_callback::py_json::python_dumps(&document),
                updated_at,
                id,
            ),
        )
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework workspace mapping update failed");
            FastApiError::internal()
        })?;
    Ok(())
}

/// Lowercase hex SHA-256.
fn hex_sha256(value: &[u8]) -> String {
    use sha2::{Digest as _, Sha256};
    let digest = Sha256::digest(value);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// `runtime_work_service._ensure_owned_device`: the pure-DB owned-device check
/// the compile/dispatch paths run before building an execution request
/// (`device_service.get_device_by_device_id` → `resolve_owned_device_alias`,
/// then the runtime route identity as the source's fallback). It deliberately
/// does not consult the online state, unlike `ensure_device_online`.
pub(super) async fn ensure_owned_device(
    state: &AppState,
    user_id: i64,
    device_id: &str,
) -> Result<(), FastApiError> {
    let owned =
        crate::device_identity::resolve_owned_device_alias(&state.mysql, user_id, device_id)
            .await
            .map_err(|error| {
                tracing::error!(?error, "wework owned device read failed");
                FastApiError::internal()
            })?;
    if owned.is_some() {
        return Ok(());
    }
    let routed = resolve_runtime_route_identity(&state.mysql, user_id, device_id)
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework device route read failed");
            FastApiError::internal()
        })?;
    if routed.is_some() {
        return Ok(());
    }
    Err(FastApiError::detail(
        StatusCode::NOT_FOUND,
        "Device not found or access denied",
    ))
}

/// `native.ensure_device_online`: the owned device route plus its online entry.
pub(super) async fn ensure_device_online(
    state: &AppState,
    user_id: i64,
    device_id: &str,
) -> Result<String, FastApiError> {
    let identity = resolve_runtime_route_identity(&state.mysql, user_id, device_id)
        .await
        .map_err(|error| {
            tracing::error!(?error, "wework device route read failed");
            FastApiError::internal()
        })?
        .ok_or_else(|| {
            FastApiError::json_body(
                StatusCode::NOT_FOUND,
                json!({"detail": {"code": "device_not_found", "message": "Device not found or access denied"}}),
            )
        })?;
    if crate::device_online_state::read_online_state::<Value>(
        state.redis.as_ref(),
        user_id,
        &identity.runtime_device_id,
    )
    .await?
    .is_none()
    {
        return Err(FastApiError::json_body(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"detail": {"code": "device_offline", "message": "Device is offline"}}),
        ));
    }
    Ok(identity.runtime_device_id)
}

fn bind_workspace(execution: &mut Value, workspace_path: &str, device_id: &str) {
    if let Some(object) = execution.as_object_mut() {
        object.insert("new_session".to_string(), json!(false));
        object.insert("standalone_chat_workspace".to_string(), json!(false));
        object.insert("client_user_message_id".to_string(), Value::Null);
        object.insert("system_prompt".to_string(), json!(""));
        object.insert("project_workspace_path".to_string(), json!(workspace_path));
        object.insert(
            "workspace".to_string(),
            json!({"project": {
                "project_id": null,
                "workspace_source": "local_path",
                "execution_target_type": "local",
                "device_id": device_id,
                "project_workspace_path": workspace_path,
                "local_path": workspace_path,
            }}),
        );
    }
}

#[derive(brz_mysql::FromMysqlRow)]
struct RuntimeAttachment {
    #[mysql(rename = "subtask_contexts_id")]
    id: i64,
    #[mysql(rename = "subtask_contexts_subtask_id")]
    subtask_id: i64,
    #[mysql(rename = "subtask_contexts_name")]
    name: String,
    #[mysql(rename = "subtask_contexts_type_data")]
    type_data: Value,
}

// Keep the caller's order and the query's one-row-per-authorized-ID semantics.
fn ordered_attachments<'a>(
    ids: &'a [i64],
    rows: Vec<RuntimeAttachment>,
) -> impl Iterator<Item = RuntimeAttachment> + 'a {
    let mut ready: std::collections::HashMap<_, _> =
        rows.into_iter().map(|row| (row.id, row)).collect();
    ids.iter().filter_map(move |id| ready.remove(id))
}

#[test]
fn requested_order_only_includes_available_attachments_once() {
    let rows = [21, 22].map(|id| RuntimeAttachment {
        id,
        subtask_id: 1,
        name: "image.png".into(),
        type_data: json!({}),
    });
    let ordered: Vec<_> = ordered_attachments(&[22, 23, 21, 22], rows.into())
        .map(|row| row.id)
        .collect();
    assert_eq!(ordered, [22, 21]);
}

#[async_trait::async_trait]
impl wegent_runtime_work::ContinuationCompiler for AppState {
    async fn interpreted_answer(&self, owner: i64, body: &Value) -> Result<Value, FastApiError> {
        crate::dingtalk_chatbot_owner::runtime::interpreted(self, owner, body).await
    }

    async fn attachments(&self, owner: i64, ids: &[i64]) -> Result<Vec<Value>, FastApiError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let query_ids = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let selected = {
            ["id", "subtask_id", "name", "type_data"]
                .map(|column| format!("subtask_contexts.{column} AS subtask_contexts_{column}"))
                .join(", ")
        };
        let rows: Vec<RuntimeAttachment> = self.mysql.fetch_all(
            format!(
                "SELECT {selected} \nFROM subtask_contexts \nWHERE subtask_contexts.id IN ({query_ids}) \
                 AND subtask_contexts.user_id = {owner} AND subtask_contexts.context_type = 'attachment' \
                 AND subtask_contexts.status = 'ready'"
            ),
            (),
        ).await.map_err(|error| {
            tracing::error!(%error, "runtime attachment lookup failed");
            FastApiError::internal()
        })?;
        Ok(ordered_attachments(ids, rows)
            .map(|row| {
                json!({
                    "id": row.id,
                    "subtask_id": row.subtask_id,
                    "original_filename": row.type_data.get("original_filename").cloned().unwrap_or_else(|| json!(row.name)),
                    "mime_type": row.type_data.get("mime_type").cloned().unwrap_or_else(|| json!("")),
                    "file_size": row.type_data.get("file_size").cloned().unwrap_or_else(|| json!(0)),
                    "file_extension": row.type_data.get("file_extension").cloned().unwrap_or_else(|| json!("")),
                })
            })
            .collect())
    }

    async fn compile(
        &self,
        owner: i64,
        task: &str,
        device: &str,
        message: &str,
        context: wegent_runtime_work::ContinuationContext<'_>,
        binding: Option<&Value>,
        selection: &Value,
        attachment_ids: &[i64],
    ) -> Result<Value, FastApiError> {
        let history = context.history();
        let path = &history.workspace_path;
        let team_id = binding.and_then(|h| h["wegentTeam"]["id"].as_i64());
        let selection = continuation_model(selection)?;
        if let Some(team_id) = team_id {
            let mut intent = json!({"schemaVersion":3,"wegentTeamId":team_id,"taskId":task,"deviceId":device,"workspacePath":path,"runtime":history.runtime,"newSession":false,"message":message,"attachmentIds":attachment_ids,"origin":history.origin});
            if let Some(provider) = binding
                .and_then(|h| h["providerInstanceId"].as_str())
                .filter(|s| !s.trim().is_empty())
            {
                intent["providerInstanceId"] = json!(provider);
            }
            if let Some(model) = selection {
                intent["modelId"] = json!(model.model_name);
                intent["modelType"] = json!(model.model_type);
                intent["modelOptions"] = json!(model.options);
            }
            return Box::pin(materialize::continue_team(self, owner, intent)).await;
        }
        if !context.authorized_board_task()
            && history
                .origin
                .as_ref()
                .and_then(Value::as_object)
                .is_some_and(materialize::delegated_origin)
        {
            return Err(FastApiError::forbidden(
                "Insufficient permission to execute in this project",
            ));
        }
        let title: String = message
            .trim()
            .lines()
            .next()
            .unwrap_or("Untitled runtime task")
            .chars()
            .take(80)
            .collect();
        let (acp_native, delegated_acp_cloud) = if history.runtime == "acp" {
            resolve_acp_continuation_model(binding, selection.as_ref())?
        } else {
            (None, None)
        };
        let native = selection
            .as_ref()
            .filter(|s| history.runtime == "codex" && s.model_type == "runtime");
        let account = user_row(self, owner).await?;
        let principal = native.map(|model| {
            (
                model,
                account.user_name.clone(),
                account.role.clone(),
                account.preferences.clone(),
            )
        });
        let cloud_selection = if acp_native.is_some() || native.is_some() {
            None
        } else {
            delegated_acp_cloud.as_ref().or(selection.as_ref())
        };
        let mut request = compile_execution(
            self,
            account,
            task,
            device,
            message,
            &title,
            "",
            cloud_selection,
            attachment_ids,
            history.personal_runtime_control && !context.authorized_board_task(),
        )
        .await?;
        if let Some((model_id, provider, options)) = acp_native {
            request["model_config"] = json!({"model_id": model_id, "model_provider": provider});
            materialize::apply_runtime_options(&mut request, &options)?;
        } else if let Some((model, name, role, preferences)) = principal {
            request["model_config"] = if let Some(provider) = model
                .options
                .get("runnerModelProvider")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                json!({"model_id":model.model_name,"model_provider":provider})
            } else {
                Value::Object(
                    wegent_execution_preparation::subscription::generation_scope(
                        self.mysql.clone(),
                        owner,
                        name,
                        role,
                        crate::responses::create::socket_runtime_model::runtime_config(
                            self,
                            Some(owner),
                            &model.model_name,
                            Some(&Value::Object(model.options.clone())),
                        ),
                    )
                    .await?,
                )
            };
            materialize::apply_runtime_options(&mut request, &model.options)?;
            crate::responses::create::runtime_config::apply_user_runtime_config(
                &self.mysql,
                &mut request["model_config"],
                owner,
                Some(&preferences),
            )
            .await?;
        }
        bind_workspace(&mut request, path, device);
        request["origin"] = json!(history.origin);
        if context.authorized_board_task() {
            let origin = &request["origin"];
            request["cloud_project_id"] = origin
                .get("cloudProjectId")
                .unwrap_or(&origin["cloud_project_id"])
                .clone();
        }
        if selection.is_some() && history.runtime == "claude_code" {
            request["model_config"]["default_headers"]["X-Wegent-Upstream-Header-wecode-executor"] =
                json!("claude");
        }
        request["backend_url"] =
            json!(crate::config::env_or_dotenv("BACKEND_INTERNAL_URL").unwrap_or_default());
        request["additional_context"] = json!({});
        request["connector_authorization"] = json!([]);
        request["legacy_session_fallback"] = json!(false);
        Ok(request)
    }
}

type AcpContinuationResolution = (
    Option<(String, String, Map<String, Value>)>,
    Option<ModelSelection>,
);

fn resolve_acp_continuation_model(
    binding: Option<&Value>,
    selection: Option<&ModelSelection>,
) -> Result<AcpContinuationResolution, FastApiError> {
    let Some(model) = selection else {
        return Ok((None, None));
    };
    let provider = materialize::resolve_acp_provider(
        binding.and_then(|h| h["providerInstanceId"].as_str()),
        &model.options,
    )?;
    match materialize::resolve_acp_model(
        provider,
        Some(&model.model_name),
        Some(&model.model_type),
        &model.options,
    )? {
        materialize::AcpModelResolution::Native { model_id, provider } => Ok((
            Some((
                model_id.to_owned(),
                provider.to_owned(),
                model.options.clone(),
            )),
            None,
        )),
        materialize::AcpModelResolution::DelegatedCloud { model_id } => Ok((
            None,
            Some(ModelSelection {
                model_name: model_id.to_owned(),
                model_type: model.model_type.clone(),
                options: model.options.clone(),
                from_persisted: model.from_persisted,
            }),
        )),
        materialize::AcpModelResolution::None => Ok((None, None)),
    }
}

fn continuation_model(selection: &Value) -> Result<Option<ModelSelection>, FastApiError> {
    if selection.is_null() {
        return Ok(None);
    }
    let field = |key: &str| {
        selection[key]
            .as_str()
            .filter(|v| !v.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid model selection"))
    };
    let selection = ModelSelection {
        model_name: field("modelName")?,
        model_type: field("modelType")?,
        options: selection["options"]
            .as_object()
            .cloned()
            .unwrap_or_default(),
        from_persisted: false,
    };
    Ok(Some(selection))
}

#[test]
fn continuation_can_use_existing_model() {
    assert!(continuation_model(&Value::Null).unwrap().is_none());
    assert!(continuation_model(&json!({})).is_err());
    assert!(
        continuation_model(&json!({"modelName":"m","modelType":"public"}))
            .unwrap()
            .is_some()
    );
}

#[test]
fn acp_continuation_extracts_native_model_id_and_rejects_foreign_provider() {
    let selected = continuation_model(&json!({
        "modelName": "acp:[\"antigravity\",\"gemini-4-carbon\"]",
        "modelType": "runtime",
        "options": {
            "providerInstanceId": "antigravity",
            "nativeModelId": "gemini-4-carbon",
            "runnerModelProvider": "antigravity"
        }
    }))
    .unwrap();
    let (native, cloud) = resolve_acp_continuation_model(
        Some(&json!({"providerInstanceId": "antigravity"})),
        selected.as_ref(),
    )
    .unwrap();
    assert!(cloud.is_none());
    let (model_id, provider, _) = native.unwrap();
    assert_eq!(model_id, "gemini-4-carbon");
    assert_eq!(provider, "antigravity");

    let delegated = continuation_model(&json!({
        "modelName": "acp:[\"antigravity\",\"cloud-model\"]",
        "modelType": "public",
        "options": {
            "providerInstanceId": "antigravity",
            "weworkAntigravityModel": "cloud-model"
        }
    }))
    .unwrap();
    let (native, cloud) = resolve_acp_continuation_model(
        Some(&json!({"providerInstanceId": "antigravity"})),
        delegated.as_ref(),
    )
    .unwrap();
    assert!(native.is_none());
    assert_eq!(cloud.unwrap().model_name, "cloud-model");

    let mismatched = continuation_model(&json!({
        "modelName": "acp:[\"antigravity\",\"gemini-4-carbon\"]",
        "modelType": "runtime",
        "options": {
            "providerInstanceId": "antigravity",
            "nativeModelId": "gemini-4-carbon",
            "runnerModelProvider": "other"
        }
    }))
    .unwrap();
    assert!(
        resolve_acp_continuation_model(
            Some(&json!({"providerInstanceId": "antigravity"})),
            mismatched.as_ref(),
        )
        .is_err()
    );
}
