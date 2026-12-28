// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectStoreKind {
    Local,
    Backend,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskProviderKind {
    Local,
    Backend,
    Github,
    Gitlab,
    DingtalkAitable,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ProjectCreate {
    pub name: String,
    pub project_key: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_task_provider")]
    pub task_provider: TaskProviderKind,
    #[serde(default = "default_provider_config")]
    pub provider_config: Value,
}

fn default_task_provider() -> TaskProviderKind {
    TaskProviderKind::Local
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ProjectDescriptor {
    pub id: String,
    pub public_id: Option<String>,
    pub project_key: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub project_store: ProjectStoreKind,
    pub task_provider: TaskProviderKind,
    #[serde(default = "default_provider_config")]
    pub provider_config: Value,
    #[serde(default = "default_version")]
    pub version: i64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct ProjectUpdate {
    pub version: i64,
    pub tag_change: Option<ProjectTagChange>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub leader_agent_id: Option<Option<String>>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub tags: Option<Vec<String>>,
    pub provider_config: Option<Value>,
    pub board_config: Option<Value>,
    pub board_views: Option<Value>,
    pub card_display: Option<Value>,
    pub pull_request_automation: Option<Value>,
    pub workflow_definition: Option<Value>,
    pub collaboration_groups: Option<Value>,
    pub automatic_processing_rules: Option<Value>,
    pub execution_environment: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ProjectTagChange {
    pub source: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TaskCreateOptions {
    pub start_at: Option<String>,
    pub due_at: Option<String>,
    pub personal_task: bool,
    /// Reserve the Issue for interactive assignment after runner selection.
    pub assignment_pending: bool,
    pub request_id: Option<String>,
}

impl TaskCreateOptions {
    pub fn parse_assignment_pending(item: &Value) -> Result<bool, &'static str> {
        match item.get("assignment_pending") {
            None => Ok(false),
            Some(Value::Bool(pending)) => Ok(*pending),
            Some(_) => Err("assignment_pending must be a boolean"),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TaskCreate {
    pub milestone_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_status")]
    pub status: String,
    #[serde(default = "default_priority")]
    pub priority: String,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub assignee_user_id: Option<i64>,
    #[serde(default)]
    pub assignee_agent_id: Option<String>,
    #[serde(default)]
    pub assignee_group_id: Option<String>,
    #[serde(default)]
    pub workflow: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct TaskUpdate {
    #[serde(default, deserialize_with = "deserialize_optional_id")]
    pub milestone_id: Option<Option<String>>,
    pub position: Option<TaskPosition>,
    pub version: i64,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_id: Option<Option<String>>,
    pub tags: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub assignee_agent_id: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub assignee_user_id: Option<Option<i64>>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub assignee_group_id: Option<Option<String>>,
    pub execution_payload: Option<Value>,
    pub workflow: Option<Option<Value>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaskPosition {
    #[serde(
        alias = "beforeItemId",
        deserialize_with = "deserialize_position_anchor"
    )]
    pub before_item_id: Option<String>,
}

fn deserialize_position_anchor<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(deserializer)
}

// A missing patch field preserves the binding. An explicit null clears it.
fn deserialize_optional_id<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ChatAgentCreate {
    pub execution_policy: Option<Value>,
    pub model_policy: Option<Value>,
    pub name: String,
    pub display_name: Option<String>,
    pub namespace: Option<String>,
    #[serde(default = "default_chat_agent_runtime")]
    pub runtime: String,
    pub model: Option<String>,
    pub model_type: Option<String>,
    pub model_namespace: Option<String>,
    #[serde(default)]
    pub allowed_models: Option<Vec<Value>>,
    pub capability_description: Option<String>,
    pub category: Option<String>,
    #[serde(default)]
    pub capability_mode: Option<String>,
    pub system_prompt: Option<String>,
    pub visibility: Option<String>,
    pub execution_environment: Option<String>,
    pub execution_mode: Option<String>,
    pub execution_device_id: Option<String>,
    #[serde(default = "default_max_concurrent_executions")]
    pub max_concurrent_executions: u64,
    #[serde(default = "default_workspace_policy")]
    pub workspace_policy: String,
    #[serde(default)]
    pub local_project_id: Option<i64>,
    #[serde(default)]
    pub created_by_user_id: Option<i64>,
    #[serde(default)]
    pub plugins: Vec<Value>,
    #[serde(default)]
    pub additional_skills: Vec<Value>,
    #[serde(default = "default_mcp_servers")]
    pub mcp_servers: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ChatAgentUpdate {
    pub execution_policy: Option<Value>,
    pub model_policy: Option<Value>,
    pub version: i64,
    pub name: Option<String>,
    pub display_name: Option<String>,
    pub namespace: Option<String>,
    pub runtime: Option<String>,
    pub model: Option<String>,
    pub model_type: Option<String>,
    pub model_namespace: Option<String>,
    pub allowed_models: Option<Vec<Value>>,
    pub capability_description: Option<String>,
    pub category: Option<String>,
    pub capability_mode: Option<String>,
    pub system_prompt: Option<String>,
    pub status: Option<String>,
    pub visibility: Option<String>,
    pub execution_environment: Option<String>,
    pub execution_mode: Option<String>,
    pub execution_device_id: Option<String>,
    pub max_concurrent_executions: Option<u64>,
    pub workspace_policy: Option<String>,
    /// Explicit `null` clears the binding; a missing key keeps it unchanged.
    #[serde(default)]
    pub local_project_id: Option<Option<i64>>,
    pub plugins: Option<Vec<Value>>,
    pub additional_skills: Option<Vec<Value>>,
    pub mcp_servers: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatAgent {
    pub team_ref: String,
    pub source_project_id: String,
    pub execution_policy: Option<Value>,
    pub model_policy: Option<Value>,
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub display_name: String,
    pub namespace: String,
    pub runtime: String,
    pub model: Option<String>,
    pub model_type: Option<String>,
    pub model_namespace: String,
    pub allowed_models: Vec<Value>,
    pub capability_description: String,
    pub category: String,
    pub capability_mode: String,
    pub system_prompt: String,
    pub status: String,
    pub visibility: String,
    pub execution_environment: String,
    pub execution_mode: String,
    pub execution_device_id: Option<String>,
    pub max_concurrent_executions: u64,
    pub workspace_policy: String,
    pub local_project_id: Option<i64>,
    pub plugins: Vec<Value>,
    pub additional_skills: Vec<Value>,
    pub mcp_servers: Value,
    pub created_by_user_id: i64,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LocalExecutionClaim {
    pub execution_device_id: Option<String>,
    pub runtime_instance_id: String,
    pub device_capacity: u64,
    pub runtime_active: u64,
    pub runtime_active_task_ids: Vec<String>,
    pub lease_seconds: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalExecution {
    pub id: i64,
    pub loop_item_id: String,
    pub cloud_project_id: String,
    pub task_title: String,
    pub task_status: Option<String>,
    pub task_priority: Option<String>,
    pub agent_id: String,
    pub assigner_user_id: i64,
    pub execution_environment: String,
    pub execution_device_id: Option<String>,
    pub runtime_instance_id: Option<String>,
    pub status: String,
    pub display_state: String,
    pub observed_state: String,
    pub sync_state: String,
    pub priority_weight: i64,
    pub queued_at: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub lease_expires_at: Option<String>,
    pub heartbeat_at: Option<String>,
    pub claimed_at: Option<String>,
    pub start_requested_at: Option<String>,
    pub observed_at: Option<String>,
    pub cancel_requested_at: Option<String>,
    pub attempt_no: i64,
    pub previous_execution_id: Option<i64>,
    pub execution_scope: String,
    pub last_event_seq: i64,
    pub termination_reason: String,
    pub retry_attempt: i64,
    pub error_message: String,
    pub execution_note: String,
    pub approval_status: Option<String>,
    pub approved_by_user_id: Option<i64>,
    pub rejected_reason: Option<String>,
    pub runtime_device_id: Option<String>,
    pub runtime_task_id: Option<String>,
    #[serde(rename = "runtime_payload")]
    pub execution_payload: Option<Value>,
    pub max_retries: i64,
    pub agent_name: String,
    pub agent_system_prompt: String,
    pub agent_model: Option<String>,
    pub agent_local_project_id: Option<i64>,
    pub agent_max_concurrent_executions: u64,
    pub agent_plugins: Vec<Value>,
    pub agent_runtime: String,
    pub agent_additional_skills: Vec<Value>,
    pub agent_mcp_servers: Value,
    #[serde(skip)]
    pub agent_bots: Value,
    #[serde(skip)]
    pub agent_collaboration_model: Value,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

fn default_max_concurrent_executions() -> u64 {
    1
}

fn default_workspace_policy() -> String {
    "project".to_owned()
}

fn default_chat_agent_runtime() -> String {
    "codex".to_owned()
}

fn default_mcp_servers() -> Value {
    Value::Object(Default::default())
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LocalComment {
    #[serde(default)]
    pub actor_user_id: Option<String>,
    #[serde(default)]
    pub runtime_owner_user_id: Option<String>,
    #[serde(default)]
    pub actor_display_name: Option<String>,
    #[serde(default)]
    pub runtime_shared: bool,
    #[serde(default)]
    pub generation_source: String,
    #[serde(default)]
    pub publication_source: String,
    #[serde(default)]
    pub confirmation_state: String,
    #[serde(default)]
    pub trace_ref: Option<String>,
    #[serde(default)]
    pub trace_state: String,
    pub id: i64,
    pub message_id: String,
    pub client_message_id: Option<String>,
    pub project_id: String,
    pub task_id: String,
    pub sender_type: String,
    pub sender_id: String,
    pub sender_name: String,
    pub message_type: String,
    pub content: String,
    pub metadata: Value,
    pub trigger_message_id: Option<String>,
    pub reply_to_message_id: Option<String>,
    pub thread_root_message_id: Option<String>,
    pub status: String,
    pub sequence_number: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LocalCommentCreate {
    pub project_id: String,
    pub task_id: String,
    pub client_message_id: Option<String>,
    pub sender_type: String,
    pub sender_id: String,
    pub sender_name: String,
    pub content: String,
    pub metadata: Value,
    pub reply_to_message_id: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct LocalRuntimeCommentStart<'a> {
    pub project_id: &'a str,
    pub task_id: &'a str,
    pub agent_id: &'a str,
    pub trigger_message_id: &'a str,
    pub runtime_device_id: &'a str,
    pub runtime_task_id: &'a str,
    pub prompt: Option<&'a str>,
    pub model: Option<&'a str>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TaskReorder {
    pub parent_id: Option<String>,
    pub status: Option<String>,
    pub item_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct TaskSearch {
    #[serde(default)]
    pub query: String,
    pub project_id: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub tag: Option<String>,
    pub creator_user_id: Option<i64>,
    pub parent_id: Option<String>,
    pub has_children: Option<bool>,
    #[serde(default = "default_search_limit")]
    pub limit: usize,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IssueComment {
    pub id: String,
    pub body: String,
    pub author: String,
    pub web_url: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RuntimeTaskAddress {
    #[serde(alias = "deviceId")]
    pub device_id: String,
    #[serde(alias = "taskId")]
    pub task_id: String,
    #[serde(default, alias = "taskTitle")]
    pub task_title: Option<String>,
    #[serde(default, alias = "backendTaskId")]
    pub backend_task_id: Option<i64>,
    #[serde(
        default,
        alias = "modelSelection",
        skip_serializing_if = "Option::is_none"
    )]
    pub model_selection: Option<Value>,
    #[serde(
        default,
        alias = "executionContext",
        skip_serializing_if = "Option::is_none"
    )]
    pub execution_context: Option<Value>,
    #[serde(default, alias = "workflowNodeId")]
    pub workflow_node_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TaskBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stand_in_pending: Option<bool>,
    pub id: String,
    pub cloud_project_id: String,
    pub loop_item_id: Option<String>,
    pub task_user_id: i64,
    pub device_id: String,
    pub task_id: String,
    pub task_title: Option<String>,
    pub backend_task_id: Option<i64>,
    #[serde(rename = "modelSelection", skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<Value>,
    #[serde(rename = "executionContext", skip_serializing_if = "Option::is_none")]
    pub execution_context: Option<Value>,
    pub workflow_node_id: Option<String>,
    #[serde(default)]
    pub workflow_stage_input: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub human_assignment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_round_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignment_id: Option<String>,
    pub binding_type: String,
    pub linked_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BinaryInput {
    pub display_name: String,
    #[serde(default)]
    pub content_type: Option<String>,
    pub base64: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ProjectFile {
    pub id: String,
    pub cloud_project_id: String,
    pub path: String,
    pub name: String,
    pub kind: String,
    pub content_type: Option<String>,
    pub size_bytes: i64,
    pub sha256: Option<String>,
    pub description: String,
    pub created_by_user_id: i64,
    pub updated_by_user_id: i64,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TaskAttachment {
    pub id: String,
    pub loop_item_id: String,
    pub display_name: String,
    pub content_type: Option<String>,
    pub size_bytes: i64,
    pub sha256: String,
    pub created_by_user_id: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeliveryAsset {
    pub id: String,
    pub kind: String,
    pub display_name: String,
    pub relative_path: String,
    pub content_type: Option<String>,
    pub size_bytes: i64,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Delivery {
    pub id: String,
    pub title: String,
    pub version: i64,
    pub loop_item_id: String,
    pub created_by_user_id: i64,
    pub source_task_binding_id: Option<String>,
    pub source_task_snapshot: Option<Value>,
    pub status: String,
    pub created_at: String,
    pub delivered_at: Option<String>,
    pub assets: Vec<DeliveryAsset>,
    #[serde(default)]
    pub fulfillments: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeliveryDetail {
    #[serde(flatten)]
    pub delivery: Delivery,
    pub markdown: String,
    pub chat: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeliveryCreate {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub chat: Option<Value>,
    #[serde(default)]
    pub source_task: Option<RuntimeTaskAddress>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct DeliveryFinalize {
    #[serde(default)]
    pub fulfillments: Vec<Value>,
    #[serde(skip)]
    pub runtime_origin: Option<RuntimeTaskAddress>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeliveryUpdate {
    pub title: String,
    pub version: i64,
    pub markdown: String,
    pub chat: Option<Value>,
    pub retained_asset_ids: Vec<String>,
    #[serde(default)]
    pub files: Vec<DeliveryUpdateFile>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeliveryUpdateFile {
    pub relative_path: String,
    pub file: BinaryInput,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LoopItem {
    pub id: String,
    pub resource_type: String,
    pub project_space: String,
    pub cloud_project_id: Option<String>,
    pub parent_id: Option<String>,
    pub public_id: Option<String>,
    pub project_key: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub description: String,
    #[serde(default)]
    pub created_by_user_id: i64,
    pub sequence_number: Option<i64>,
    pub next_item_number: Option<i64>,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub sort_order: i64,
    pub current_delivery_id: Option<String>,
    pub metadata: Value,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee_agent_id: Option<String>,
    #[serde(default)]
    pub assignee_user_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_state: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ArchivedLoopItem {
    #[serde(flatten)]
    pub item: LoopItem,
    pub archived_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ArchivedLoopItemPage {
    pub items: Vec<ArchivedLoopItem>,
    pub next_cursor: Option<String>,
}

pub fn default_status() -> String {
    "inbox".to_owned()
}

pub fn default_priority() -> String {
    "none".to_owned()
}

fn default_version() -> i64 {
    1
}

fn default_search_limit() -> usize {
    50
}

fn default_provider_config() -> Value {
    Value::Object(Default::default())
}
