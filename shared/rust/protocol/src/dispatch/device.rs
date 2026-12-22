// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::ExecutionRequest;
use serde_json::{Map, Value};

/// The canonical `ExecutionRequest.to_dict` field order
/// (`shared/models/execution.py`), which is also the recorded
/// `task:execute` data order.
pub(super) const DEVICE_EXECUTION_KEYS: [&str; 109] = [
    "task_id",
    "subtask_id",
    "subtask_next_id",
    "team_id",
    "team_name",
    "team_namespace",
    "team_owner",
    "subtask_title",
    "task_title",
    "user",
    "user_id",
    "user_name",
    "bot",
    "bot_name",
    "bot_namespace",
    "model_config",
    "system_prompt",
    "prompt",
    "kb_meta_prompt",
    "enable_tools",
    "enable_web_search",
    "enable_clarification",
    "enable_deep_thinking",
    "enable_tool_output_guard",
    "search_engine",
    "skill_names",
    "skill_configs",
    "preload_skills",
    "user_selected_skills",
    "skills",
    "skill_refs",
    "preload_skill_refs",
    "mcp_servers",
    "connector_authorization",
    "knowledge_base_ids",
    "document_ids",
    "knowledge_base_scopes",
    "external_knowledge_refs",
    "selected_knowledge_prompt",
    "provider_native_knowledge",
    "is_user_selected_kb",
    "kb_tool_access_mode",
    "workspace",
    "project_id",
    "standalone_chat_workspace",
    "workspace_source",
    "project_workspace_path",
    "execution_target_type",
    "device_id",
    "runtime_project_key",
    "runtime_project_name",
    "runtime_workspace_roots",
    "project_plugin_ids",
    "git_domain",
    "git_repo",
    "git_repo_id",
    "branch_name",
    "git_url",
    "git_auth_transport",
    "message_id",
    "user_message_id",
    "user_subtask_id",
    "is_group_chat",
    "history_limit",
    "stateless",
    "new_session",
    "legacy_session_fallback",
    "ephemeral",
    "fork_runtime",
    "inherited_sessions",
    "legacy_session_bindings",
    "collaboration_model",
    "mode",
    "request_id",
    "client_user_message_id",
    "contexts",
    "history",
    "interactive_form_answer",
    "auth_token",
    "skill_identity_token",
    "backend_url",
    "attachments",
    "is_subscription",
    "system_mcp_config",
    "task_data",
    "extra_tools",
    "timezone",
    "status",
    "progress",
    "type",
    "task_mode",
    "executor_name",
    "executor_namespace",
    "executor_image",
    "executor_type",
    "callback_url",
    "validation_params",
    "sandbox_metadata",
    "runtime_permission_profile",
    "runtime_executable_path",
    "claude_permission_mode",
    "cloud_project_id",
    "origin",
    "additional_context",
    "reasoning_config",
    "skip_git_clone",
    "created_at",
    "updated_at",
    "trace_context",
];

/// `ExecutionRequest.to_dict` for the device execution path: the canonical
/// field order and every field, including the ones this struct does not
/// serialize. Only the device dispatch uses this view.
#[must_use]
pub fn device_execution_payload(request: &ExecutionRequest, device_id: &str) -> Value {
    let mut serialized = match serde_json::to_value(request) {
        Ok(Value::Object(object)) => object,
        _ => Map::new(),
    };
    let mut payload = Map::new();
    for key in DEVICE_EXECUTION_KEYS {
        let value = match key {
            "device_id" => Value::String(device_id.to_string()),
            "project_id" => Value::from(request.device_project_id),
            "reasoning_config" => request
                .model_config
                .get("reasoning")
                .cloned()
                .unwrap_or(Value::Null),
            "task_mode" => Value::String(request.device_task_mode.clone()),
            "timezone" => Value::String(request.device_timezone.clone()),
            "contexts" => Value::Array(request.device_contexts.clone()),
            "extra_tools" => Value::Array(request.device_extra_tools.clone()),
            "project_plugin_ids" => Value::Array(
                request
                    .device_project_plugin_ids
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
            "runtime_workspace_roots" => Value::Array(
                request
                    .device_runtime_workspace_roots
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
            "skills" => Value::Array(request.device_skills.clone()),
            _ => serialized
                .remove(key)
                .unwrap_or_else(|| canonical_default(key)),
        };
        payload.insert(key.to_string(), value);
    }
    if let Some(attempt) = &request.device_execution_attempt_id {
        payload.insert(
            "execution_attempt_id".into(),
            Value::String(attempt.clone()),
        );
    }
    if let Some(message) = &request.device_chat_user_message {
        payload.insert(
            "device_chat_user_message".into(),
            Value::String(message.clone()),
        );
    }
    Value::Object(payload)
}

/// The Source contract's default for a canonical field the struct omits.
fn canonical_default(key: &str) -> Value {
    match key {
        "standalone_chat_workspace" | "ephemeral" | "skip_git_clone" => Value::Bool(false),
        "executor_name" | "executor_namespace" => Value::String(String::new()),
        "team_owner" => Value::Object(Map::new()),
        "connector_authorization"
        | "contexts"
        | "history"
        | "attachments"
        | "extra_tools"
        | "skills"
        | "inherited_sessions"
        | "legacy_session_bindings"
        | "runtime_workspace_roots"
        | "project_plugin_ids" => Value::Array(Vec::new()),
        _ => Value::Null,
    }
}
