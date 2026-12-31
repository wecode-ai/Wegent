// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `build_execution_request` for the create flow
//! (`app/services/chat/trigger/unified.py:build_execution_request` ->
//! `request_preparation.py:prepare_execution_request` ->
//! `execution/request_builder.py:TaskRequestBuilder.build`).
//!
//! The OpenAPI `POST /api/v1/responses` path builds the request with no chat
//! payload, so `web_runtime_guidance` is false, no model-options override is
//! read, and a task-level model override only appears when `setup_chat_session`
//! stored it as `labels.modelId` / `labels.forceOverrideBotModel`.
//!
//! This module assembles the [`ExecutionRequest`] from the CRDs and the
//! already-resolved session, composing the staged helpers rather than
//! reimplementing them.
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::collections::HashSet;

use crate::RequestServices;
use wegent_http_compat::FastApiError;
use wegent_llm_proxy::CredentialRequest;

use super::bot_config::{
    BotConfigInput, backend_url, build_bot_config, build_user_metadata, build_workspace, git_fields,
};
use super::contexts;
use super::dispatch::ExecutionRequest;
use super::ghost::{GhostNode, collaboration_model, load_ghost_chain, merge_ghost_capabilities};
use wegent_execution_knowledge::kb_context_creation::{self, KbToolRef};

use super::knowledge_resolution::{
    ResolvedKnowledge, persist_request_kb_contexts, resolve_knowledge,
};
use super::mcp_servers::{
    ghost_mcp_servers, load_system_mcp_servers, merge_mcp_servers, request_mcp_servers,
};
use super::model_config::{
    build_agent_config, extract_model_config, inline_agent_config_ready,
    process_model_config_placeholders,
};
use super::preflight;
use super::resolution::{
    INVALID_MODEL_BINDING, KindRow, ModelResolutionError, flat_model_config_error,
    request_model_name, resolve_model_for_bot_with_override,
};
use super::shell::{resolve_shell, shell_info};
use super::skill_generation;
use super::skills::{
    BotSkills, SkillAccess, SkillBindingContext, get_bot_skills, preload_skill_refs,
};
use super::tokens::{create_scoped_task_token, create_skill_identity_token};

#[path = "request_coordinate.rs"]
pub(super) mod coordinate;

/// The inputs the create flow has after the session setup and team resolution.
pub struct BuildExecutionRequestInput<'a> {
    pub user_id: i64,
    /// Owner of the persisted Task and its workspace and project references.
    pub task_owner_user_id: i64,
    pub user_name: &'a str,
    /// The request user's `users.git_info` (the reloaded ORM row the source
    /// hands to `_build_user_info`). The create path classifies it into the
    /// Git identity and `git_auth_transport`.
    pub user_git_info: &'a Value,
    /// The request user's `users.preferences` (`NOT NULL`, default `"{}"`),
    /// read by `_build_skill_data`'s user-managed provider branch. Every
    /// build path resolves the request `User` row before dispatch (the create
    /// flow and each native job builder), so a loaded row always supplies its
    /// stored document; `None` remains only for a caller without a user row.
    pub user_preferences: Option<&'a str>,
    pub task_id: i64,
    pub assistant_subtask_id: i64,
    pub user_subtask_id: i64,

    pub team: &'a KindRow,
    /// The first team-member bot (the recorded create cases have one member).
    pub bot: &'a KindRow,
    pub bot_role: &'a str,
    /// The team member's `prompt` when set.
    pub team_member_prompt: Option<&'a str>,
    /// The assistant subtask's `bot_ids` (`_get_bot_for_subtask`'s input; the
    /// create flow writes the team's bot ids onto the pair it inserts).
    pub bot_ids: &'a [i64],
    pub message: &'a str,
    /// The API `reasoning` selection (`ReasoningConfig`).
    pub reasoning: Option<&'a super::reasoning::ReasoningConfig>,
    pub enable_tools: bool,
    pub enable_web_search: bool,
    pub enable_deep_thinking: bool,
    /// The rewritten Task CRD JSON (override labels and KB refs).
    pub task_json: &'a Value,
    /// The request-scoped id (`get_request_id()`).
    pub request_id: &'a str,
    pub message_id: i64,
    pub is_group_chat: bool,
    /// The Task row's `project_id` (`_merge_project_workspace`); `0` when the
    /// Task carries none.
    pub task_project_id: i64,
    /// The assistant subtask row's `executor_name` / `executor_namespace`.
    pub executor_name: &'a str,
    pub executor_namespace: &'a str,
    /// `subtask.executor_deleted_at`: the create flow inserts a fresh
    /// assistant subtask, so its value is always false there.
    pub executor_deleted: bool,
    /// `TaskRequestBuilder.build`'s `new_session` argument; the create and
    /// background builders use the source default.
    pub new_session: bool,
    /// Whether an execution may start a fresh native session when the Task has
    /// no authenticated prior session evidence.
    pub allow_new_session_fallback: bool,
    /// `build_execution_request(knowledge_base_refs=...)`: this request's
    /// normalized knowledge-base refs (`_get_current_knowledge_base_refs`).
    pub knowledge_base_refs: &'a [KbToolRef],
    /// `build_execution_request(knowledge_base_names=...)`: the legacy
    /// name-only fallback used only when `knowledge_base_refs` is empty.
    pub knowledge_base_names: &'a [KbToolRef],
    /// `web_runtime_guidance` (`request_preparation.py:751-755`): the
    /// `/chat` entry point sets it when the payload's `client_origin` is the
    /// frontend; the OpenAPI path passes `false`.
    pub web_runtime_guidance: bool,
    /// Whether the caller already performed `_get_bot_for_subtask` for this
    /// request. Source resolves that Bot once inside `TaskRequestBuilder.build`
    /// and reuses the row for the team-member lookup; a caller that resolved
    /// the same first-`bot_ids` Bot itself (the `/chat` trigger) sets this so
    /// the builder reuses [`Self::bot`] instead of issuing a second identical
    /// `kinds` read.
    pub subtask_bot_resolved: bool,
    /// `build_execution_request(attachment_ids=...)`: the caller's attachment
    /// ids, used to preserve their material order.
    pub attachment_ids: &'a [i64],
}

/// `WEB_RUNTIME_GUIDANCE_MARKER` / `WEB_RUNTIME_GUIDANCE_CLOSE`
/// (`request_builder.py:71-72`).
const WEB_RUNTIME_GUIDANCE_MARKER: &str = "<wegent_runtime_guidance>";
const WEB_RUNTIME_GUIDANCE_CLOSE: &str = "</wegent_runtime_guidance>";

pub fn execution_device_id<'a>(task: &'a Value, workspace: &'a Value) -> Option<&'a str> {
    task.pointer("/spec/device_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|device| !device.is_empty())
        .or_else(|| {
            workspace
                .pointer("/project/device_id")
                .and_then(Value::as_str)
                .filter(|device| !device.is_empty())
        })
}

/// `_append_web_runtime_guidance` (`request_builder.py:1023-1082`): inject the
/// Wegent web UI runtime guidance into the system prompt.
async fn with_web_runtime_guidance(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    shell_type: &str,
    workspace: &Value,
    system_prompt: String,
) -> String {
    if system_prompt.contains(WEB_RUNTIME_GUIDANCE_MARKER) {
        return system_prompt;
    }
    let project_workspace = workspace.get("project").cloned().unwrap_or(Value::Null);
    // `_extract_task_device_id(task) or project_workspace.get("device_id")`.
    let task_device_id = execution_device_id(input.task_json, workspace);
    let device_type = match task_device_id {
        Some(device_id) => {
            web_runtime_device_type(state, input.task_owner_user_id, device_id).await
        }
        None => None,
    };
    let workspace_source = project_workspace
        .get("workspace_source")
        .and_then(Value::as_str);
    let workspace_path = project_workspace
        .get("project_workspace_path")
        .and_then(Value::as_str);
    let execution_target_type = project_workspace
        .get("execution_target_type")
        .and_then(Value::as_str);
    web_runtime_guidance_text(
        shell_type,
        device_type.as_deref(),
        task_device_id.is_some(),
        execution_target_type,
        workspace_source,
        workspace_path,
        &system_prompt,
    )
}

/// The pure half of `_append_web_runtime_guidance`: the guidance block and its
/// placement after the trimmed base prompt.
fn web_runtime_guidance_text(
    shell_type: &str,
    device_type: Option<&str>,
    has_device_id: bool,
    execution_target_type: Option<&str>,
    workspace_source: Option<&str>,
    workspace_path: Option<&str>,
    system_prompt: &str,
) -> String {
    if system_prompt.contains(WEB_RUNTIME_GUIDANCE_MARKER) {
        return system_prompt.to_string();
    }
    let environment = web_runtime_environment(
        shell_type,
        device_type,
        has_device_id,
        execution_target_type,
    );
    let mut workspace_details = Vec::new();
    if let Some(source) = workspace_source {
        workspace_details.push(format!("- workspace source: {source}"));
    }
    if let Some(path) = workspace_path {
        workspace_details.push(format!("- workspace path: {path}"));
    }
    let mut lines = vec![
        WEB_RUNTIME_GUIDANCE_MARKER.to_string(),
        "This request was started from the Wegent web UI.".to_string(),
        "Runtime environment:".to_string(),
        format!("- You are running in: {environment}."),
    ];
    lines.extend(workspace_details);
    lines.extend(
        [
            "",
            "User-facing file access:",
            "- Do not assume the user can access local paths, container paths, \
             terminal sessions, or files you create directly.",
            "- For final user-facing deliverables, follow the runtime-provided \
             artifact declaration or file-delivery instructions before your final \
             response. Writing a file alone does not publish an artifact card.",
            "- After successful delivery, mention the filename and direct the user \
             to its artifact card in the conversation to preview or download it. \
             Do not claim a downloadable artifact is available if delivery failed \
             or was not performed.",
            "- Use \"View the task files\" / \"查看任务文件\" only for browsing workspace \
             files, such as source code or intermediate files, not as a substitute \
             for delivering final user-facing files.",
            "- Keep paths in your answer as useful context when relevant, but do \
             not present a runtime path as the only way for the user to get a file.",
            "",
            "Interaction rules:",
            "- Match Wegent's web interaction model instead of giving generic \
             sandbox or local-terminal instructions.",
            "- If the task runs on a selected device, remember that generated \
             files remain on that device; the artifact card provides access after \
             successful declaration, without uploading file contents to Backend.",
            WEB_RUNTIME_GUIDANCE_CLOSE,
        ]
        .map(str::to_string),
    );
    let guidance = lines.join("\n");
    let base_prompt = system_prompt.trim_end();
    if base_prompt.is_empty() {
        guidance
    } else {
        format!("{base_prompt}\n\n{guidance}")
    }
}

/// `_describe_web_runtime_environment` (`request_builder.py:1084-1116`).
fn web_runtime_environment(
    shell_type: &str,
    device_type: Option<&str>,
    has_device_id: bool,
    execution_target_type: Option<&str>,
) -> &'static str {
    if has_device_id {
        return match device_type {
            Some("local" | "app") => "local device selected in Wegent",
            Some("cloud") => "cloud device or remote sandbox selected in Wegent",
            _ => "selected Wegent device",
        };
    }
    match execution_target_type {
        Some("cloud") => return "Wegent-managed cloud sandbox",
        Some("local") => return "local device configured for this workspace project",
        _ => {}
    }
    match shell_type {
        "ClaudeCode" | "Agno" | "Codex" => "Wegent-managed disposable execution sandbox",
        "Dify" => "external service configured by the selected bot",
        "Chat" => "Wegent web chat runtime",
        _ => "Wegent-managed execution runtime",
    }
}

/// `_get_device_type` (`request_builder.py:1127-1150`): resolve a Device CRD
/// type; any failure leaves the environment label without a device.
async fn web_runtime_device_type(
    state: &RequestServices,
    user_id: i64,
    device_id: &str,
) -> Option<String> {
    match wegent_devices::device_upgrade::owned_active_device(&state.mysql, user_id, device_id)
        .await
    {
        Ok(Some(device)) => device
            .json
            .get("spec")
            .and_then(|spec| spec.get("deviceType"))
            .and_then(Value::as_str)
            .map(str::to_string),
        Ok(None) => None,
        Err(error) => {
            tracing::warn!(
                ?error,
                device_id,
                "failed to resolve device type for guidance"
            );
            None
        }
    }
}

/// `_get_base_system_prompt`: the bot's own Ghost prompt (last in the chain),
/// with the team-member prompt appended and wrapped in `<base_prompt>`.
fn base_system_prompt(chain: &[GhostNode], team_member_prompt: Option<&str>) -> String {
    let own_prompt = chain
        .last()
        .map(|node| {
            node.spec
                .get("systemPrompt")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string()
        })
        .unwrap_or_default();
    let mut prompts: Vec<String> = Vec::new();
    if !own_prompt.is_empty() {
        prompts.push(own_prompt);
    }
    if let Some(member) = team_member_prompt.filter(|value| !value.trim().is_empty()) {
        prompts.push(member.to_string());
    }
    let combined = prompts.join("\n\n");
    if combined.is_empty() {
        String::new()
    } else {
        format!("<base_prompt>\n{combined}\n</base_prompt>")
    }
}

/// `_build_skill_data` -> the metadata `skill_configs` entries: the resolved
/// Skills list itself (`resolved_skills`), including each entry's present-null
/// text fields and its truthiness-gated optional keys.
fn skill_configs(skills: &BotSkills) -> Vec<Value> {
    skills.skills.clone()
}

/// `_derive_task_mode`: the Task labels' `taskType` then `type`, defaulting to
/// `chat`.
fn task_mode(task_json: &Value) -> String {
    task_json
        .get("metadata")
        .and_then(|metadata| metadata.get("labels"))
        .and_then(|labels| {
            labels
                .get("taskType")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    labels
                        .get("type")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
        })
        .unwrap_or("chat")
        .to_string()
}

pub(super) use wegent_execution_preparation::request_dependency as dependency;

/// `_resolve_model_for_bot`'s failures: a read failure is the create flow's
/// dependency error; an invalid model binding or rejected override renders as
/// a `400`.
pub fn model_resolution_error(error: ModelResolutionError) -> FastApiError {
    match error {
        ModelResolutionError::Mysql(error) => dependency(error),
        ModelResolutionError::Invalid(message) => FastApiError::detail_with_reason(
            brz_http_server::StatusCode::BAD_REQUEST,
            message,
            Some(INVALID_MODEL_BINDING),
        ),
    }
}

/// `build_execution_request` for the OpenAPI create flow: the request's
/// `{"type": "skill"}` names (`openapi_responses.py:759,804`) become bare refs.
pub async fn build_execution_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    preload_skills: &[String],
    generation: Option<&Value>,
    created_git_repository: Option<&Value>,
) -> Result<ExecutionRequest, FastApiError> {
    let requested: Vec<Value> = preload_skills.iter().cloned().map(Value::String).collect();
    let request = build_request_with_runtime(
        state,
        input,
        false,
        &requested,
        generation,
        ExecutionOverrides {
            created_git_repository,
            include_coordinate_members: true,
            ..Default::default()
        },
    )
    .await?;
    if generation.is_some()
        && super::model_config::media_model_type(&request.model_config["modelType"]).is_none()
    {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::BAD_REQUEST,
            "Generation options are only supported for image or video models",
        ));
    }
    Ok(request)
}

/// Generation tools call TaskRequestBuilder directly, before the ordinary
/// chat runtime overlay. The deployment credential adapter runs after build.
pub async fn generation_model(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
) -> Result<Value, FastApiError> {
    let request = build_request_with_runtime(
        state,
        input,
        false,
        &[],
        None,
        ExecutionOverrides {
            generation_tool: true,
            ..Default::default()
        },
    )
    .await?;
    Ok(request.model_config)
}

/// Borrow per-turn context separately from the shared compiler dependencies.
pub struct ChatContext<'a> {
    pub created_git_repository: Option<&'a Value>,
    pub device_caller: Option<&'a wegent_identity::user_reader::UserRecord>,
}

/// Socket.IO chat passes user-selected skills through the standard compiler,
/// including the access checks and provider OAuth handling.
pub async fn build_chat_execution_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &[Value],
    generation: Option<&Value>,
    runtime_model: Option<serde_json::Map<String, Value>>,
    context: ChatContext<'_>,
) -> Result<ExecutionRequest, FastApiError> {
    build_request_with_runtime(
        state,
        input,
        is_subscription,
        preload_skills,
        generation,
        ExecutionOverrides {
            runtime_model,
            created_git_repository: context.created_git_repository,
            device_caller: context.device_caller,
            include_coordinate_members: true,
            generation_tool: false,
            caller_handles_contexts: false,
        },
    )
    .await
}

/// Prepare a fresh turn whose caller owns context enrichment and dispatch.
pub async fn prepare_chat_turn(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    runtime_model: Option<serde_json::Map<String, Value>>,
) -> Result<ExecutionRequest, FastApiError> {
    build_request_with_runtime(
        state,
        input,
        false,
        &[],
        None,
        ExecutionOverrides {
            runtime_model,
            include_coordinate_members: true,
            caller_handles_contexts: true,
            ..Default::default()
        },
    )
    .await
}

/// Subscription-selected skills pass through the ordinary metadata and MCP
/// compiler rather than being appended as unresolved request objects.
pub async fn build_subscription_execution_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    preload_skills: &[Value],
) -> Result<ExecutionRequest, FastApiError> {
    super::background::build(state, input, true, preload_skills, None).await
}

/// Background jobs compile every Team member; existing API defaults stay intact.
pub async fn build_background_execution_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    lead_model: Option<serde_json::Map<String, Value>>,
) -> Result<ExecutionRequest, FastApiError> {
    super::background::build(state, input, false, &[], lead_model).await
}

pub(super) async fn build_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &[Value],
    generation: Option<&Value>,
    runtime_model: Option<serde_json::Map<String, Value>>,
) -> Result<ExecutionRequest, FastApiError> {
    build_request_with_runtime(
        state,
        input,
        is_subscription,
        preload_skills,
        generation,
        ExecutionOverrides {
            runtime_model,
            ..Default::default()
        },
    )
    .await
}

#[derive(Default)]
struct ExecutionOverrides<'a> {
    device_caller: Option<&'a wegent_identity::user_reader::UserRecord>,
    runtime_model: Option<serde_json::Map<String, Value>>,
    created_git_repository: Option<&'a Value>,
    include_coordinate_members: bool,
    generation_tool: bool,
    caller_handles_contexts: bool,
}

struct ExecutionConnections<'a> {
    project_group: bool,
    git_accounts: &'a Value,
    mcp_preferences: Option<&'a str>,
}

impl<'a> ExecutionConnections<'a> {
    fn for_task(task: &Value, git: &'a Value, preferences: Option<&'a str>) -> Self {
        let labels = &task["metadata"]["labels"];
        let project_group = wegent_protocol::project_group_task_labels(labels);

        Self {
            project_group,
            git_accounts: if project_group { &Value::Null } else { git },
            mcp_preferences: if project_group { None } else { preferences },
        }
    }

    fn task_data(&self) -> Result<Option<Value>, FastApiError> {
        if self.project_group {
            return Ok(Some(serde_json::json!({"project_group_execution":true})));
        }
        wegent_mcp_providers::mcp_user_service::build_request_task_data(self.mcp_preferences)
    }
}

mod compile;

// Share one request compiler across chat, tools and jobs. Keep its large
// state machine out of every caller, including each channel's drop path.
fn build_request_with_runtime<'a>(
    state: &'a RequestServices,
    input: &'a BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &'a [Value],
    generation: Option<&'a Value>,
    overrides: ExecutionOverrides<'a>,
) -> BoxFuture<'a, Result<ExecutionRequest, FastApiError>> {
    Box::pin(compile::build(
        state,
        input,
        is_subscription,
        preload_skills,
        generation,
        overrides,
    ))
}

// Source appends connector grants after the configured and skill servers.
// Resolve grants first so superseded personal skills cannot leak into the list.
fn compile_leader_servers(request: &mut ExecutionRequest, configured: usize, shell: &str) {
    let slot = &mut request.bot[0]["mcp_servers"];
    let mut servers = slot.as_array_mut().map(std::mem::take).unwrap_or_default();
    crate::skills::append_coding_mcp_before_connectors(
        &mut servers,
        &crate::skills::BotSkills {
            skills: request.skill_configs.clone(),
            ..Default::default()
        },
        shell,
        configured,
    );
    *slot = Value::Array(servers);
}

/// Apply the knowledge projection to the request.
fn apply_knowledge(request: &mut ExecutionRequest, knowledge: &ResolvedKnowledge) {
    request.knowledge_base_ids = knowledge.knowledge_base_ids.clone();
    request.document_ids = knowledge.document_ids.clone();
    request.knowledge_base_scopes = knowledge.knowledge_base_scopes.clone();
    request.external_knowledge_refs = Some(knowledge.external_knowledge_refs.clone());
    request.selected_knowledge_prompt = knowledge.selected_knowledge_prompt.clone();
    request.provider_native_knowledge = knowledge.provider_native_knowledge;
    request.is_user_selected_kb = knowledge.is_user_selected_kb;
    request.kb_tool_access_mode = Some(knowledge.kb_tool_access_mode.clone());
    request.kb_meta_prompt = knowledge.kb_meta_prompt.clone();
    for skill in &knowledge.provider_skills {
        if !request
            .preload_skills
            .iter()
            .any(|existing| existing.as_str() == Some(skill.as_str()))
        {
            request.preload_skills.push(Value::String(skill.clone()));
        }
        if !request
            .user_selected_skills
            .iter()
            .any(|existing| existing.as_str() == Some(skill.as_str()))
        {
            request
                .user_selected_skills
                .push(Value::String(skill.clone()));
        }
    }
}

/// The resolved shell type + base image for the bot's `shellRef`.
async fn resolve_shell_type(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    owner: i64,
) -> Result<(String, Option<String>), FastApiError> {
    let shell_ref = input
        .bot
        .json
        .0
        .get("spec")
        .and_then(|spec| spec.get("shellRef"));
    let Some(shell_ref) = shell_ref else {
        return Ok(("Chat".to_string(), None));
    };
    let name = shell_ref.get("name").and_then(Value::as_str).unwrap_or("");
    let namespace = shell_ref
        .get("namespace")
        .and_then(Value::as_str)
        .unwrap_or("default");
    // `_resolve_shell_info(bot, team.user_id)` is keyed by the *team's* owner,
    // not the caller (`request_builder.py:2193,2228`), so the owner/search
    // order follows the bot's owning namespace.
    let shell = resolve_shell(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        owner,
        name,
        namespace,
    )
    .await
    .map_err(dependency)?
    .ok_or_else(|| {
        FastApiError::detail(
            brz_http_server::StatusCode::INTERNAL_SERVER_ERROR,
            format!("Shell reference '{namespace}/{name}' is unavailable"),
        )
    })?;
    Ok(shell_info(&shell.json.0))
}

#[cfg(test)]
#[path = "request_inline_tests.rs"]
mod tests;
