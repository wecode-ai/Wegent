// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{Map, Value};
use thiserror::Error;

use super::execution::{ExecutionRequest, KnowledgeBaseScope, FULL_KB_TOOL_ACCESS_MODE};

/// Map the top-level routing model without re-encoding opaque provider fields.
pub fn map_request_model(body: &[u8], model: &str) -> serde_json::Result<Vec<u8>> {
    use serde::Deserialize;
    use serde_json::value::RawValue;

    // The routing projection skips unrelated fields and rejects duplicate model keys.
    #[derive(Deserialize)]
    struct Routing<'a> {
        #[serde(borrow, default, deserialize_with = "present")]
        model: Option<&'a RawValue>,
    }

    fn present<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<&'de RawValue>, D::Error> {
        <&RawValue>::deserialize(de).map(Some)
    }

    let start_object = body.iter().position(|byte| !byte.is_ascii_whitespace());
    let Some(open) = start_object.filter(|&index| body[index] == b'{') else {
        return Err(serde::de::Error::custom(
            "model request must be a JSON object",
        ));
    };
    let routing: Routing = serde_json::from_slice(body)?;
    if let Some(raw) = routing.model {
        let raw = raw.get();
        if serde_json::from_str::<String>(raw).is_ok_and(|current| current == model) {
            return Ok(body.to_vec());
        }
        let start = raw.as_ptr() as usize - body.as_ptr() as usize;
        let mut mapped = body[..start].to_vec();
        serde_json::to_writer(&mut mapped, model)?;
        mapped.extend_from_slice(&body[start + raw.len()..]);
        return Ok(mapped);
    }
    let rest = &body[open + 1..];
    let mut mapped = body[..=open].to_vec();
    mapped.extend_from_slice(br#""model":"#);
    serde_json::to_writer(&mut mapped, model)?;
    if rest.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'}') {
        mapped.push(b',');
    }
    mapped.extend_from_slice(rest);
    Ok(mapped)
}

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("OpenAI Responses request must be a JSON object")]
    ExpectedObject,
}

#[derive(Debug, Clone)]
pub struct OpenAIResponsesRequest {
    raw: Value,
}

impl OpenAIResponsesRequest {
    pub fn from_value(raw: Value) -> Result<Self, ProtocolError> {
        if !raw.is_object() {
            return Err(ProtocolError::ExpectedObject);
        }
        Ok(Self { raw })
    }

    pub fn background(&self) -> bool {
        self.raw
            .get("background")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    pub fn to_execution_request(&self) -> ExecutionRequest {
        let metadata = object_field(&self.raw, "metadata");
        let (prompt, history) = convert_input(self.raw.get("input").cloned());

        ExecutionRequest {
            task_id: get_id_string(&metadata, "task_id").unwrap_or_default(),
            subtask_id: get_id_string(&metadata, "subtask_id").unwrap_or_default(),
            team_namespace: get_string(&metadata, "team_namespace"),
            bot: metadata
                .get("bot")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new())),
            model_config: self
                .raw
                .get("model_config")
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new())),
            system_prompt: self
                .raw
                .get("instructions")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            prompt,
            history,
            mcp_servers: convert_tools(self.raw.get("tools")),
            knowledge_base_scopes: convert_knowledge_base_scopes(
                metadata.get("knowledge_base_scopes"),
            ),
            kb_tool_access_mode: normalize_kb_tool_access_mode(metadata.get("kb_tool_access_mode")),
            skip_git_clone: metadata
                .get("skip_git_clone")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            new_session: metadata
                .get("new_session")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            ephemeral: metadata
                .get("ephemeral")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            fork_runtime: metadata.get("fork_runtime").cloned(),
            inherited_sessions: metadata
                .get("inherited_sessions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
            task_type: get_string(&metadata, "type"),
            workspace_source: get_string(&metadata, "workspace_source"),
            project_workspace_path: get_string(&metadata, "project_workspace_path")
                .or_else(|| project_workspace_path(&metadata)),
            runtime_workspace_roots: metadata
                .get("runtime_workspace_roots")
                .or_else(|| metadata.get("runtimeWorkspaceRoots"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            runtime_project_key: get_string(&metadata, "runtime_project_key")
                .or_else(|| get_string(&metadata, "runtimeProjectKey")),
            runtime_project_name: get_string(&metadata, "runtime_project_name")
                .or_else(|| get_string(&metadata, "runtimeProjectName")),
            device_id: get_string(&metadata, "device_id"),
            message_id: get_i64_optional(&metadata, "message_id"),
            executor_name: get_string(&metadata, "executor_name"),
            executor_namespace: get_string(&metadata, "executor_namespace"),
            platform_device_execution: false,
            agent_home_runtime_task_id: None,
            bound_claude_session_id: None,
            bound_claude_journal_project: None,
            claude_input_id: None,
            claude_edit: None,
            stand_in_task_permissions: None,
            stand_in_command_approval: None,
            issue_review_responsibilities: None,
            verified_dingtalk_source: None,
            direct_owner_id: None,
            owner_stand_in_chat: false,
            stand_in_private_conversation: false,
            backend_url: get_string(&metadata, "backend_url"),
            validation_params: metadata
                .get("validation_params")
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new())),
            user_name: get_string(&metadata, "user_name")
                .or_else(|| metadata_user_string(&metadata, "user_name")),
            auth_token: get_string(&metadata, "auth_token"),
            runtime_auth_token: get_string(&metadata, "runtime_auth_token"),
            skill_identity_token: get_string(&metadata, "skill_identity_token"),
            // Keep the explicit Backend fallback marker out of opaque extras
            // so consumers read the same typed semantic field.
            legacy_session_fallback: legacy_session_fallback(&metadata),
            extra: extra_metadata(&metadata),
        }
    }
}

fn convert_input(input: Option<Value>) -> (Value, Vec<Value>) {
    match input.unwrap_or_else(|| Value::String(String::new())) {
        Value::Array(items) => convert_array_input(items),
        Value::Null => (Value::String(String::new()), Vec::new()),
        value => (value, Vec::new()),
    }
}

fn convert_array_input(items: Vec<Value>) -> (Value, Vec<Value>) {
    let Some(first) = items.first().and_then(Value::as_object) else {
        return (Value::Array(items), Vec::new());
    };

    if first
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|value| matches!(value, "input_text" | "input_image"))
    {
        return (Value::Array(items), Vec::new());
    }

    if !first.contains_key("role") {
        return (Value::Array(items), Vec::new());
    }

    convert_message_input(items)
}

fn convert_message_input(items: Vec<Value>) -> (Value, Vec<Value>) {
    let mut prompt = Value::String(String::new());
    let mut history = Vec::new();

    for item in items {
        if item
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|role| role == "user")
        {
            prompt = item
                .get("content")
                .cloned()
                .unwrap_or_else(|| Value::String(String::new()));
        }
        history.push(item);
    }

    if history
        .last()
        .and_then(|item| item.get("role"))
        .and_then(Value::as_str)
        .is_some_and(|role| role == "user")
    {
        history.pop();
    }

    (prompt, history)
}

fn convert_tools(tools: Option<&Value>) -> Vec<Value> {
    tools
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(convert_mcp_tool)
        .collect()
}

fn convert_mcp_tool(tool: &Value) -> Option<Value> {
    if tool.get("type").and_then(Value::as_str) != Some("mcp") {
        return None;
    }

    let mut server = Map::new();
    copy_renamed(tool, &mut server, "server_label", "name");
    copy_renamed(tool, &mut server, "server_url", "url");
    copy_renamed(tool, &mut server, "server_type", "type");
    copy_renamed(tool, &mut server, "server_auth", "auth");
    copy_same(tool, &mut server, "command");
    copy_same(tool, &mut server, "args");
    copy_same(tool, &mut server, "env");
    Some(Value::Object(server))
}

fn convert_knowledge_base_scopes(value: Option<&Value>) -> Vec<KnowledgeBaseScope> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(convert_knowledge_base_scope)
        .collect()
}

fn convert_knowledge_base_scope(item: &Value) -> Option<KnowledgeBaseScope> {
    let object = item.as_object()?;
    let knowledge_base_id = read_i64_value(object.get("knowledge_base_id")?)?;
    if knowledge_base_id <= 0 {
        return None;
    }

    Some(KnowledgeBaseScope {
        knowledge_base_id,
        scope_restricted: object
            .get("scope_restricted")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        document_ids: object
            .get("document_ids")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    })
}

fn normalize_kb_tool_access_mode(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(FULL_KB_TOOL_ACCESS_MODE)
        .to_owned()
}

fn object_field(value: &Value, key: &str) -> Map<String, Value> {
    value
        .get(key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn extra_metadata(metadata: &Map<String, Value>) -> Map<String, Value> {
    metadata
        .iter()
        .filter(|(key, _)| !KNOWN_METADATA_KEYS.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

const KNOWN_METADATA_KEYS: &[&str] = &[
    "task_id",
    "subtask_id",
    "team_namespace",
    "bot",
    "knowledge_base_scopes",
    "kb_tool_access_mode",
    "skip_git_clone",
    "new_session",
    LEGACY_SESSION_FALLBACK,
    "ephemeral",
    "fork_runtime",
    "inherited_sessions",
    "type",
    "workspace_source",
    "project_workspace_path",
    "workspace",
    "runtime_workspace_roots",
    "runtimeWorkspaceRoots",
    "runtime_project_key",
    "runtimeProjectKey",
    "runtime_project_name",
    "runtimeProjectName",
    "device_id",
    "message_id",
    "executor_name",
    "executor_namespace",
    "backend_url",
    "validation_params",
    "user_name",
    "auth_token",
    "runtime_auth_token",
    "skill_identity_token",
];

pub const LEGACY_SESSION_FALLBACK: &str = "legacy_session_fallback";

fn legacy_session_fallback(metadata: &Map<String, Value>) -> bool {
    metadata
        .get(LEGACY_SESSION_FALLBACK)
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn get_i64_optional(object: &Map<String, Value>, key: &str) -> Option<i64> {
    object.get(key).and_then(read_i64_value)
}

fn get_string(object: &Map<String, Value>, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

fn get_id_string(object: &Map<String, Value>, key: &str) -> Option<String> {
    object.get(key).and_then(id_value_string)
}

fn id_value_string(value: &Value) -> Option<String> {
    match value {
        Value::String(value) if !value.trim().is_empty() => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

fn project_workspace_path(metadata: &Map<String, Value>) -> Option<String> {
    let workspace = metadata.get("workspace")?.as_object()?;
    workspace
        .get("project_workspace_path")
        .or_else(|| workspace.get("local_path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn metadata_user_string(metadata: &Map<String, Value>, key: &str) -> Option<String> {
    metadata
        .get("user")
        .and_then(Value::as_object)?
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn read_i64_value(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|raw| raw.parse().ok()))
}

fn copy_renamed(source: &Value, target: &mut Map<String, Value>, from: &str, to: &str) {
    if let Some(value) = source.get(from) {
        target.insert(to.to_owned(), value.clone());
    }
}

fn copy_same(source: &Value, target: &mut Map<String, Value>, key: &str) {
    copy_renamed(source, target, key, key);
}

#[cfg(test)]
mod routing_tests {
    use super::map_request_model;

    #[test]
    fn maps_only_the_top_level_model_token() {
        for (body, expected) in [
            (
                r#"{ "model":null, "n":1.00 }"#,
                r#"{ "model":"x", "n":1.00 }"#,
            ),
            (
                r#"{ "nested":{"model":"a"} }"#,
                r#"{"model":"x", "nested":{"model":"a"} }"#,
            ),
            (r#"{ "model":"\u0078" }"#, r#"{ "model":"\u0078" }"#),
        ] {
            assert_eq!(
                map_request_model(body.as_bytes(), "x").unwrap(),
                expected.as_bytes()
            );
        }
        assert!(map_request_model(br#"{"model":"a","model":"b"}"#, "x").is_err());
    }
}
