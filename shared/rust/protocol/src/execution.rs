// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

pub const FULL_KB_TOOL_ACCESS_MODE: &str = "full";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StandInPermissionMode {
    #[default]
    ReadOnly,
    WorkspaceWrite,
    FullAccess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StandInCommandApproval {
    Manual,
    Ai,
    // Legacy settings never authorized unattended execution on source tasks.
    Automatic,
    #[serde(rename = "automatic-confirmed")]
    AutomaticConfirmed,
}

impl StandInCommandApproval {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Ai => "ai",
            Self::Automatic => "automatic",
            Self::AutomaticConfirmed => "automatic-confirmed",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandInTaskPermissions {
    pub permission_mode: StandInPermissionMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_approval: Option<StandInCommandApproval>,
}

impl StandInTaskPermissions {
    pub fn from_role(role: &Value) -> Self {
        Self::deserialize(&role["taskPermissions"]).unwrap_or_default()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandInChannelTaskPolicy {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<StandInChannelTaskRestriction>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandInChannelTaskRestriction {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cross_device: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentKind {
    ClaudeCode,
    CodeX,
    Agno,
    Dify,
    ImageValidator,
    Unsupported(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeBaseScope {
    pub knowledge_base_id: i64,
    pub scope_restricted: bool,
    pub document_ids: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ExecutionRequest {
    #[serde(default, deserialize_with = "deserialize_id_string")]
    pub task_id: String,
    #[serde(default, alias = "turn_id", deserialize_with = "deserialize_id_string")]
    pub subtask_id: String,
    pub team_namespace: Option<String>,
    pub bot: Value,
    pub model_config: Value,
    pub system_prompt: String,
    pub prompt: Value,
    pub history: Vec<Value>,
    pub mcp_servers: Vec<Value>,
    pub knowledge_base_scopes: Vec<KnowledgeBaseScope>,
    pub kb_tool_access_mode: String,
    pub skip_git_clone: bool,
    pub new_session: bool,
    /// Backend-selected fresh-session fallback, preserved through wire metadata.
    pub legacy_session_fallback: bool,
    pub ephemeral: bool,
    pub fork_runtime: Option<Value>,
    pub inherited_sessions: Vec<Value>,
    #[serde(alias = "type")]
    pub task_type: Option<String>,
    pub workspace_source: Option<String>,
    pub project_workspace_path: Option<String>,
    #[serde(
        default,
        alias = "runtimeWorkspaceRoots",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub runtime_workspace_roots: Vec<String>,
    #[serde(alias = "runtimeProjectKey")]
    pub runtime_project_key: Option<String>,
    #[serde(alias = "runtimeProjectName")]
    pub runtime_project_name: Option<String>,
    pub device_id: Option<String>,
    pub message_id: Option<i64>,
    pub executor_name: Option<String>,
    pub executor_namespace: Option<String>,
    pub backend_url: Option<String>,
    pub validation_params: Value,
    pub user_name: Option<String>,
    pub auth_token: Option<String>,
    pub runtime_auth_token: Option<String>,
    pub skill_identity_token: Option<String>,
    /// Set only by the authenticated platform task adapter on a device.
    #[serde(skip)]
    pub platform_device_execution: bool,
    /// Set by the device from its RuntimeWork task, never from a dispatch payload.
    #[serde(skip)]
    pub agent_home_runtime_task_id: Option<String>,
    /// Set at launch from the task's locally owned Claude session binding.
    #[serde(skip)]
    pub bound_claude_session_id: Option<String>,
    /// The verified project directory for that locally owned session.
    #[serde(skip)]
    pub bound_claude_journal_project: Option<String>,
    /// An edit prepared by the owning Runtime from its local journal receipt.
    #[serde(skip)]
    pub claude_edit: Option<ClaudeEditFork>,
    /// Identifies the original user input in an owned Claude turn.
    #[serde(skip)]
    pub claude_input_id: Option<String>,
    /// Derived by the owning Runtime from its trusted task record before launch.
    #[serde(skip)]
    pub stand_in_task_permissions: Option<StandInTaskPermissions>,
    /// Derived from verified settings without granting filesystem permissions.
    #[serde(skip)]
    pub stand_in_command_approval: Option<StandInCommandApproval>,
    /// Current local role scope for native review of a bound Issue. Never a permission grant.
    #[serde(skip)]
    pub issue_review_responsibilities: Option<String>,
    #[serde(skip)]
    pub verified_dingtalk_source: Option<(i64, String)>,
    /// Local owner input admitted by Runtime. The account is verified at read time.
    #[serde(skip)]
    pub direct_owner_id: Option<i64>,
    /// Set at launch for a trusted owner turn in a private assistant chat.
    #[serde(skip)]
    pub owner_stand_in_chat: bool,
    /// Set only by the owning Runtime after resolving a persisted private assistant conversation.
    #[serde(skip)]
    pub stand_in_private_conversation: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn deserialize_id_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    match Value::deserialize(deserializer)? {
        Value::String(value) => Ok(value),
        Value::Number(value) => Ok(value.to_string()),
        Value::Null => Ok(String::new()),
        other => Err(de::Error::custom(format!(
            "expected string or number id, got {other}"
        ))),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeEditFork {
    pub target_session_id: String,
    pub replaced_user_id: String,
    pub boundary: ClaudeEditBoundary,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaudeEditBoundary {
    First { user_offset: u64, journal_end: u64 },
    After { parent_id: String },
}

impl Default for ExecutionRequest {
    fn default() -> Self {
        Self {
            task_id: String::new(),
            subtask_id: String::new(),
            team_namespace: None,
            bot: Value::Array(Vec::new()),
            model_config: Value::Object(Default::default()),
            system_prompt: String::new(),
            prompt: Value::String(String::new()),
            history: Vec::new(),
            mcp_servers: Vec::new(),
            knowledge_base_scopes: Vec::new(),
            kb_tool_access_mode: FULL_KB_TOOL_ACCESS_MODE.to_owned(),
            skip_git_clone: false,
            new_session: false,
            legacy_session_fallback: false,
            ephemeral: false,
            fork_runtime: None,
            inherited_sessions: Vec::new(),
            task_type: None,
            workspace_source: None,
            project_workspace_path: None,
            runtime_workspace_roots: Vec::new(),
            runtime_project_key: None,
            runtime_project_name: None,
            device_id: None,
            message_id: None,
            executor_name: None,
            executor_namespace: None,
            backend_url: None,
            validation_params: Value::Object(Default::default()),
            user_name: None,
            auth_token: None,
            runtime_auth_token: None,
            skill_identity_token: None,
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
            extra: Map::new(),
        }
    }
}

/// Classify persisted managed Tasks, including those recorded before the explicit scope.
pub fn project_group_task_labels(labels: &Value) -> bool {
    labels["source"] == "project_automation"
        && labels["projectGroupExecution"]
            .as_bool()
            .unwrap_or_else(|| {
                // Existing managed Tasks predate the explicit group origin label.
                labels["dispatchRole"] == "executor"
                    || !labels["projectAutomationManagerSubtaskId"].is_null()
            })
}

impl ExecutionRequest {
    pub fn is_subscription(&self) -> bool {
        self.extra.get("is_subscription").and_then(Value::as_bool) == Some(true)
    }

    /// Project groups use their assigned Bot capabilities on every resumed turn.
    pub fn project_group_execution(&self) -> bool {
        self.extra
            .get("task_data")
            .is_some_and(|data| data["project_group_execution"] == true)
            || self
                .extra
                .get("origin")
                .is_some_and(Self::project_group_origin)
    }

    pub fn project_group_origin(origin: &Value) -> bool {
        origin["dispatch_kind"] == "collaboration_group"
            || origin["collaboration_dispatch_execution_id"]
                .as_i64()
                .is_some_and(|id| id > 0)
            || origin
                .get("dispatchId")
                .or_else(|| origin.get("dispatch_id"))
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("collaboration-group:"))
    }

    pub fn retain_project_group_scope(&mut self) {
        self.extra.insert(
            "task_data".into(),
            serde_json::json!({"project_group_execution": true}),
        );
    }

    pub fn uses_ephemeral_codex_thread(&self) -> bool {
        self.ephemeral
            && self
                .extra
                .get("persist_runtime_thread")
                .and_then(Value::as_bool)
                != Some(true)
    }

    pub fn persist_runtime_thread(&mut self) {
        self.extra
            .insert("persist_runtime_thread".to_owned(), Value::Bool(true));
    }

    pub fn use_ephemeral_codex_thread(&mut self) {
        self.ephemeral = true;
        self.extra.remove("persist_runtime_thread");
    }

    pub fn is_local_project(&self) -> bool {
        self.extra
            .get("origin")
            .and_then(|origin| origin.get("projectStore"))
            .and_then(Value::as_str)
            == Some("local")
    }

    pub fn clear_backend_credentials(&mut self) {
        self.backend_url = None;
        self.auth_token = None;
        self.runtime_auth_token = None;
        self.skill_identity_token = None;
    }

    pub fn resolved_shell_type(&self) -> Option<String> {
        if self
            .task_type
            .as_deref()
            .is_some_and(|task_type| task_type.eq_ignore_ascii_case("validation"))
        {
            return Some("imagevalidator".to_owned());
        }

        extract_shell_type(&self.bot)
    }

    pub fn resolved_agent_kind(&self) -> AgentKind {
        let Some(shell_type) = self.resolved_shell_type() else {
            return AgentKind::Unsupported(String::new());
        };

        match shell_type.as_str() {
            "claudecode" => AgentKind::ClaudeCode,
            "codex" => AgentKind::CodeX,
            "agno" => AgentKind::Agno,
            "dify" => AgentKind::Dify,
            "imagevalidator" => AgentKind::ImageValidator,
            _ => AgentKind::Unsupported(shell_type),
        }
    }

    pub fn cwd(&self) -> Option<&str> {
        self.project_workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    }

    pub fn variable_context(&self) -> Value {
        let mut value = serde_json::to_value(self).unwrap_or_else(|_| Value::Object(Map::new()));
        let Value::Object(object) = &mut value else {
            return Value::Object(Map::new());
        };
        // Derived context must never reuse a value supplied by an earlier turn.
        object.remove("backend_api_url");
        if let Some(task_type) = &self.task_type {
            object.insert("type".to_owned(), Value::String(task_type.clone()));
        }
        if let Some(auth_token) = &self.auth_token {
            object.insert("task_token".to_owned(), Value::String(auth_token.clone()));
        }
        if let Some(backend) = self
            .backend_url
            .as_deref()
            .filter(|url| !url.trim().is_empty())
        {
            let base = backend.trim().trim_end_matches('/');
            let root = base.strip_suffix("/api").unwrap_or(base);
            object.insert(
                "backend_api_url".to_owned(),
                Value::String(format!("{root}/api")),
            );
        }
        value
    }

    pub fn git_url(&self) -> Option<String> {
        value_string(self.extra.get("git_url"))
            .or_else(|| value_string(self.extra.get("gitUrl")))
            .or_else(|| value_path_string(&self.extra, &["workspace", "repository", "gitUrl"]))
            .or_else(|| value_path_string(&self.extra, &["workspace", "repository", "git_url"]))
            .or_else(|| value_path_string(&self.extra, &["repository", "gitUrl"]))
            .or_else(|| value_path_string(&self.extra, &["repository", "git_url"]))
    }
}

fn extract_shell_type(bot: &Value) -> Option<String> {
    let candidate = match bot {
        Value::Object(object) => object.get("shell_type"),
        Value::Array(bots) => bots.first().and_then(|first| first.get("shell_type")),
        _ => None,
    }?;

    candidate
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase)
}

fn value_path_string(root: &Map<String, Value>, path: &[&str]) -> Option<String> {
    let mut current = root.get(*path.first()?)?;
    for key in &path[1..] {
        current = current.as_object()?.get(*key)?;
    }
    value_string(Some(current))
}

fn value_string(value: Option<&Value>) -> Option<String> {
    value?
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// Native Runtime RPC methods that inspect an owned device without changing it.
pub fn is_runtime_read_method(method: &str) -> bool {
    matches!(
        method,
        "runtime.tasks.list"
            | "runtime.tasks.get"
            | "runtime.runner.catalog"
            | "runtime.tasks.transcript"
            | "runtime.tasks.transcript.search"
            | "runtime.archived_conversations.list"
    )
}

#[cfg(test)]
mod tests {
    use super::{ExecutionRequest, StandInTaskPermissions};
    use serde_json::json;

    #[test]
    fn backend_api_context_normalizes_prefix_and_rebinds_on_followup() {
        for backend in [
            "https://backend.example",
            "https://backend.example/",
            "https://backend.example/api",
            "https://backend.example/api/",
        ] {
            let mut request = ExecutionRequest {
                backend_url: Some(backend.into()),
                ..Default::default()
            };
            assert_eq!(
                request.variable_context()["backend_api_url"],
                "https://backend.example/api"
            );
            assert_eq!(request.variable_context()["backend_url"], backend);
            request.backend_url = Some("https://other.example/deployment/api/".into());
            assert_eq!(
                request.variable_context()["backend_api_url"],
                "https://other.example/deployment/api"
            );
        }
        for backend_url in [None, Some(""), Some(" \t\n")] {
            let request: ExecutionRequest = serde_json::from_value(json!({
                "backend_url": backend_url,
                "backend_api_url": "https://stale.example/api"
            }))
            .unwrap();
            assert!(request.variable_context().get("backend_api_url").is_none());
        }
    }

    #[test]
    fn deserializes_numeric_task_identity_as_strings() {
        let request: ExecutionRequest = serde_json::from_value(json!({
            "task_id": 123,
            "subtask_id": 456
        }))
        .expect("numeric task identity should deserialize");

        assert_eq!(request.task_id, "123");
        assert_eq!(request.subtask_id, "456");
    }

    #[test]
    fn deserializes_string_task_identity_as_strings() {
        let request: ExecutionRequest = serde_json::from_value(json!({
            "task_id": "task-123",
            "subtask_id": "subtask-456"
        }))
        .expect("string task identity should deserialize");

        assert_eq!(request.task_id, "task-123");
        assert_eq!(request.subtask_id, "subtask-456");
    }

    #[test]
    fn submitted_request_cannot_set_trusted_stand_in_task_permissions() {
        let request: ExecutionRequest = serde_json::from_value(json!({
            "stand_in_task_permissions": {"permissionMode": "full-access"},
            "stand_in_command_approval": "manual",
            "issue_review_responsibilities": "forged",
            "owner_stand_in_chat": true,
            "direct_owner_id": 7,
            "stand_in_private_conversation": true
        }))
        .unwrap();
        assert_eq!(request.stand_in_task_permissions, None);
        assert_eq!(request.stand_in_command_approval, None);
        assert_eq!(request.issue_review_responsibilities, None);
        assert!(!request.owner_stand_in_chat);
        assert_eq!(request.direct_owner_id, None);
        assert!(!request.stand_in_private_conversation);
        let trusted = ExecutionRequest {
            stand_in_task_permissions: Some(StandInTaskPermissions::default()),
            stand_in_command_approval: Some(super::StandInCommandApproval::Manual),
            issue_review_responsibilities: Some("local scope".into()),
            owner_stand_in_chat: true,
            direct_owner_id: Some(7),
            stand_in_private_conversation: true,
            ..Default::default()
        };
        let serialized = serde_json::to_value(trusted).unwrap();
        assert!(serialized["stand_in_task_permissions"].is_null());
        assert!(serialized["stand_in_command_approval"].is_null());
        assert!(serialized["issue_review_responsibilities"].is_null());
        assert!(serialized["owner_stand_in_chat"].is_null());
        assert!(serialized["direct_owner_id"].is_null());
        assert!(serialized["stand_in_private_conversation"].is_null());
    }
}
