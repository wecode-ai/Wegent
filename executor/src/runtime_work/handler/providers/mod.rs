// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

pub(super) mod antigravity;

use super::*;

pub(super) struct SessionContext {
    pub restore_startup: Option<Arc<RestoreStartupGate>>,
    pub execution_context: Result<Option<Value>, String>,
    pub portable_input: Option<String>,
    pub direct_private_owner: bool,
    pub restored_bot_grants: bool,
    pub has_task_link: bool,
    pub permission_revision: Option<uuid::Uuid>,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn prepare_provider_session(
        &self,
        mut turn: SpawnTurnRequest,
        context: SessionContext,
    ) -> Option<PreparedShell<'_>> {
        let SessionContext {
            restore_startup,
            execution_context,
            portable_input,
            direct_private_owner,
            restored_bot_grants,
            has_task_link,
            permission_revision,
        } = context;
        let task = turn.local_task_id.clone();
        let handoff_first_launch = if turn
            .request
            .extra
            .get(super::handoff::HANDOFF_FIRST_TURN_EXTRA)
            == Some(&Value::Bool(true))
        {
            turn.request
                .extra
                .get(super::handoff::HANDOFF_SEGMENT_ID_EXTRA)
                .and_then(Value::as_str)
                .zip(
                    turn.request
                        .extra
                        .get("handoffLaunchToken")
                        .and_then(Value::as_str),
                )
                .map(|(seg, tok)| (seg.to_owned(), tok.to_owned()))
        } else {
            None
        };
        let result = if is_codex_runtime(&turn.runtime) {
            self.prepare_codex_session(turn, restore_startup, execution_context, portable_input)
        } else {
            let invalid_context = |message| AppIpcError::new("invalid_execution_context", message);
            // Keep the admitted request intact until the provider can take ownership.
            let prepared = execution_context
                .map_err(invalid_context)
                .and_then(|policy| {
                    if turn.runtime == "acp" {
                        self.prepare_acp_shell(
                            &mut turn,
                            restore_startup,
                            direct_private_owner,
                            restored_bot_grants,
                        )
                    } else if is_claude_runtime(&turn.runtime) {
                        self.prepare_claude_shell(
                            &mut turn,
                            restore_startup,
                            has_task_link,
                            permission_revision,
                            policy,
                        )
                    } else {
                        Err(AppIpcError::new(
                            "unsupported_runtime",
                            format!("unsupported runtime: {}", turn.runtime),
                        ))
                    }
                });
            match prepared {
                Ok(shell) => Some(shell),
                Err(error) => {
                    self.fail_session_shell_preparation(turn, error);
                    None
                }
            }
        };
        // If pre-spawn provider preparation failed (returning None), mark any
        // handoff first-turn segment Failed immediately so `mark_handoff_segment_running`
        // cannot wedge it in `running` without a spawned turn closure (P1-1).
        if result.is_none() {
            if let Some((seg_id, launch_token)) = handoff_first_launch {
                self.finish_handoff_segment_fenced(
                    &task,
                    &seg_id,
                    crate::runtime_work::store::HandoffExecutionState::Failed,
                    None,
                    &launch_token,
                );
            }
        }
        result
    }
}

pub(super) use super::acp_turns::save_model_binding;

pub(super) fn binds_automatic_permission_revision(runtime: &str, task: &RuntimeTaskLink) -> bool {
    is_claude_runtime(runtime) || acp_turns::is_protected_opencode_task(task)
}

pub(super) use super::acp_providers::model_index::{
    pinned_labels, pinned_model, ModelPage, PAGE_SIZE,
};

pub(super) fn unsupported_workspace_setup(
    runtime: &str,
    is_protected: impl FnOnce() -> bool,
) -> Option<AppIpcError> {
    let is_acp = runtime == "acp";
    if !(is_acp || is_claude_runtime(runtime)) || !is_protected() {
        return None;
    }
    if is_acp {
        Some(acp_turns::unsupported_acp_policy())
    } else {
        Some(AppIpcError::new(
            "unsupported_execution_policy",
            "Protected Claude Code requires an existing workspace without project setup",
        ))
    }
}

pub(super) fn session_permission_policy(
    runtime: &str,
    request: &ExecutionRequest,
    task: &RuntimeTaskLink,
) -> Result<Option<uuid::Uuid>, AppIpcError> {
    if !is_claude_runtime(runtime) {
        return Ok(None);
    }
    use crate::runtime_work::stand_in_task_permissions::{
        task_permission_revision, task_permission_state,
    };
    let revision = task_permission_revision(task);
    if task_permission_state(task).1
        && !claude_turns::supports_protected_turn(request, revision, task)
    {
        return Err(AppIpcError::new(
            "unsupported_execution_policy",
            "Claude Code cannot enforce the execution policy required for this delegated task",
        ));
    }
    Ok(revision)
}

pub(super) fn allows_direct_private_owner(turn: &SpawnTurnRequest) -> bool {
    turn.request.owner_stand_in_chat
        || (turn.runtime == "acp"
            && turn.request.stand_in_private_conversation
            && matches!(
                turns::StandInPermissionSource::from_queued_request(&turn.request),
                turns::StandInPermissionSource::SavedTask
                    | turns::StandInPermissionSource::OwnerTurn
            )
            && !super::automatic_turns::is_automatic_input(&turn.request)
            && !turn.request.extra.contains_key("standInSchedule")
            && !turn.request.extra.contains_key("resource_event_keys")
            && turn
                .request
                .extra
                .get("source")
                .is_none_or(|source| source["source"] != "im"))
}

pub(super) fn requires_stop_on_permission_change(task: &RuntimeTaskLink) -> bool {
    task.runtime == "acp"
        && task.runtime_handle["providerInstanceId"] == acp_turns::PROTECTED_OPENCODE
}

pub(super) fn bind_role_model(payload: &mut Value, config: &Value) {
    if payload["providerInstanceId"] == acp_turns::PROTECTED_OPENCODE
        && acp_turns::is_manual_read_only(crate::protocol::StandInTaskPermissions::from_role(
            config,
        ))
    {
        if let Some(model) = config.get("protectedOpenCodeModel") {
            payload[acp_turns::CLOUD_MODEL_KEY] = model.clone();
        }
    }
}

pub(super) fn stored_session_id(task: &RuntimeTaskLink) -> Option<&str> {
    let handle = &task.runtime_handle;
    match task.runtime.as_str() {
        "claude_code"
            if crate::runtime_work::stand_in_task_permissions::task_permission_state(task).1 =>
        {
            handle[claude_turns::PROTECTED_CLAUDE_SESSION].as_str()
        }
        "acp" if !handle[acp_turns::CLOUD_MODEL_KEY].is_null() => {
            handle[acp_turns::PROTECTED_SESSION_KEY].as_str()
        }
        "claude_code" | "acp" => handle["executorSession"]["sessionId"].as_str(),
        _ => task.thread_id.as_deref(),
    }
}

pub(super) use super::acp_providers::{
    has_configured_provider as has_configured_acp_provider, read_catalog as acp_catalog,
};

pub(super) fn validate_independent_schedule_runtime(prepared: &Value) -> Result<(), AppIpcError> {
    let origin = &prepared["origin"];
    match prepared["runtime"].as_str() {
        Some(runtime)
            if is_claude_runtime(runtime)
                && cfg!(target_os = "macos")
                && super::stand_in_schedules::protected_schedule_origin(origin)
                && prepared["modelSelection"]["modelType"]
                    .as_str()
                    .is_some_and(|kind| super::claude_turns::CLOUD_MODEL_TYPES.contains(&kind)) =>
        {
            Ok(())
        }
        // ACP turn admission rejects a Stand-in schedule. Fail before creating a task
        // or recording acceptance for a run no ACP provider can currently execute.
        Some("acp") => Err(AppIpcError::new(
            "unsupported_execution_policy",
            "This ACP agent cannot enforce the selected workspace restrictions",
        )),
        Some(runtime) if is_claude_runtime(runtime) => Err(AppIpcError::new(
            "confirmation_runtime_unsupported",
            "Choose Codex for scheduled operation review controls",
        )),
        _ => Ok(()),
    }
}

pub(super) fn bind_scheduled_model(
    payload: &mut Value,
    connection: &ConnectionConfig,
) -> Result<(), String> {
    let gateway = claude_turns::cloud_model_gateway_base_url(&connection.backend_url)?;
    claude_turns::bind_scheduled_cloud_selection(payload, &gateway, &connection.auth_token)
}

#[cfg(test)]
pub(super) use super::codex_accounts::native_codex_default_is_usable;

#[path = "acp/pipeline.rs"]
pub(super) mod acp_pipeline;

pub(super) fn uses_pinned_stage_model(runtime: &str) -> bool {
    runtime == "acp"
}

pub(super) fn apply_pipeline_stage_binding(
    runtime: &str,
    request: &mut ExecutionRequest,
    state: &Value,
) -> Result<(), AppIpcError> {
    if uses_pinned_stage_model(runtime) {
        acp_pipeline::apply_stage_binding(request, state)?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) struct MessageSequencePolicy {
    pub supported: bool,
    pub normal_only: bool,
    keeps_provider_binding: bool,
}

pub(super) fn message_sequence_policy(runtime: &str) -> MessageSequencePolicy {
    let uses_provider_instance = runtime == "acp";
    MessageSequencePolicy {
        supported: uses_executor_session(runtime) || is_codex_runtime(runtime),
        normal_only: uses_provider_instance,
        keeps_provider_binding: uses_provider_instance,
    }
}

impl MessageSequencePolicy {
    pub(super) fn keeps_native_model_option(self, key: &str) -> bool {
        self.keeps_provider_binding && matches!(key, "providerInstanceId" | "nativeModelId")
    }

    pub(super) fn requests_plan(self, payload: &Value) -> bool {
        self.normal_only && payload["modelOptions"]["collaboration_mode"] == "plan"
    }
}

pub(super) fn uses_executor_session(runtime: &str) -> bool {
    runtime == "acp" || is_claude_runtime(runtime)
}

pub(super) fn message_sequence_session(link: &RuntimeTaskLink) -> Option<String> {
    if uses_executor_session(&link.runtime) {
        string_field(&link.runtime_handle["executorSession"], "sessionId")
    } else {
        runtime_session_id_from_link(link)
    }
}

pub(super) fn validate_sequence_provider(
    link: &RuntimeTaskLink,
    override_selection: &Value,
) -> Result<(), AppIpcError> {
    if message_sequence_policy(&link.runtime).keeps_provider_binding {
        let options = &override_selection["options"];
        let instance = string_field(options, "providerInstanceId")
            .or_else(|| string_field(options, "runnerModelProvider"));
        if instance.is_some_and(|id| link.runtime_handle["providerInstanceId"] != id) {
            return Err(AppIpcError::new(
                "provider_binding_changed",
                "Start a new conversation to use another execution tool",
            ));
        }
    }
    Ok(())
}

pub(super) fn runtime_for_stage(bot: &Value) -> Option<&'static str> {
    match bot["shell_type"].as_str()? {
        "Codex" => Some("codex"),
        "ClaudeCode" => Some("claude_code"),
        "ACP" => Some("acp"),
        _ => None,
    }
}

#[path = "acp/native_commands.rs"]
mod acp_native_commands;
pub(super) use acp_native_commands::native_commands_from_metadata;

pub(super) fn native_commands_for_task(task: &RuntimeTaskLink) -> Vec<Value> {
    if task.runtime == "acp" {
        return native_commands_from_metadata(&task.runtime_handle["executorSession"])
            .unwrap_or_default();
    }
    Vec::new()
}

#[path = "acp/binding.rs"]
mod acp_binding;
pub(super) use acp_binding::{
    bind_coordinator_provider, explicit_provider_model, pinned_stand_in_model,
    selection_provider_instance, snapshot_provider_model_labels,
};

mod model_selection;
pub(super) use model_selection::{
    conversation_runner_model, default_runner_model, native_model_selection_options,
};
