// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    inject_handoff_context_for_runtime, is_handoff_restricted_task, prepend_first_user_if_missing,
    task_model_label, HANDOFF_FIRST_TURN_EXTRA, HANDOFF_HISTORY_WINDOW, HANDOFF_SEGMENT_ID_EXTRA,
};
use crate::runtime_work::{
    api_context,
    handler::*,
    portable_handoff::{
        build_portable_handoff_context, collect_workspace_git_summary,
        configured_handoff_token_cap, extract_handoff_turns,
    },
    store::HandoffExecutionState,
};

#[derive(Clone, Debug)]
pub(in crate::runtime_work::handler) struct HandoffRetryContext {
    pub(in crate::runtime_work::handler) segment_id: String,
    pub(in crate::runtime_work::handler) expected_first_turn_id: String,
    pub(in crate::runtime_work::handler) runtime: String,
    pub(in crate::runtime_work::handler) launch_token: String,
    pub(in crate::runtime_work::handler) first_turn_id: String,
    pub(in crate::runtime_work::handler) context_block: String,
    pub(in crate::runtime_work::handler) provider_instance_id: Option<String>,
    pub(in crate::runtime_work::handler) provider_revision: Option<String>,
    pub(in crate::runtime_work::handler) permission_profile: Option<Value>,
    pub(in crate::runtime_work::handler) model_selection: Option<Value>,
    pub(in crate::runtime_work::handler) model_options: Option<serde_json::Map<String, Value>>,
}

pub(in crate::runtime_work::handler) fn apply_handoff_retry_to_request(
    retry: &HandoffRetryContext,
    payload: &mut Value,
    request: &mut ExecutionRequest,
) {
    request.new_session = true;
    request.subtask_id = retry.first_turn_id.clone();
    request.inherited_sessions.clear();
    request.bound_claude_session_id = None;
    request.extra.remove("modelSelection");
    request.extra.remove("model_selection");
    request.extra.remove("providerInstanceId");
    request.extra.remove("providerRevision");
    request.extra.remove("runtime_permission_profile");
    request.extra.remove("runtimePermissionProfile");
    request.extra.remove("runtime_command_approval");
    request.extra.remove("collaborationMode");
    if let Some(obj) = payload.as_object_mut() {
        obj.remove("modelSelection");
        obj.remove("model_selection");
        obj.remove("modelOptions");
        obj.remove("model_options");
        obj.remove("collaborationMode");
        obj.remove("collaboration_mode");
        obj.remove("providerInstanceId");
        obj.remove("providerRevision");
    }
    if let Some(ref sel) = retry.model_selection {
        payload["modelSelection"] = sel.clone();
        request
            .extra
            .insert("modelSelection".to_owned(), sel.clone());
    }
    let retry_opts = retry
        .model_selection
        .as_ref()
        .and_then(|sel| sel.get("options").and_then(Value::as_object))
        .or(retry.model_options.as_ref());
    if let Some(opts) = retry_opts {
        if let Some(approval) = opts
            .get("commandApproval")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            request.extra.insert(
                "runtime_command_approval".to_owned(),
                Value::String(approval.to_owned()),
            );
        }
        if let Some(collab) = opts
            .get("collaborationMode")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            request.extra.insert(
                "collaborationMode".to_owned(),
                Value::String(collab.to_owned()),
            );
        }
    }
    if let Some(ref perm) = retry.permission_profile {
        request
            .extra
            .insert("runtime_permission_profile".to_owned(), perm.clone());
    }
    request.extra.insert(
        HANDOFF_SEGMENT_ID_EXTRA.to_owned(),
        Value::String(retry.segment_id.clone()),
    );
    request
        .extra
        .insert(HANDOFF_FIRST_TURN_EXTRA.to_owned(), Value::Bool(true));
    request.extra.insert(
        "handoffLaunchToken".to_owned(),
        Value::String(retry.launch_token.clone()),
    );
    if let Some(ref inst) = retry.provider_instance_id {
        payload["providerInstanceId"] = json!(inst);
        request
            .extra
            .insert("providerInstanceId".to_owned(), json!(inst));
    }
    if let Some(ref rev) = retry.provider_revision {
        payload["providerRevision"] = json!(rev);
        request
            .extra
            .insert("providerRevision".to_owned(), json!(rev));
    }
    payload["runtime"] = json!(retry.runtime);
    // A retry opens without a client-side optimistic message. Project its saved
    // attachments just like the transcript, including attachment-only prompts.
    let created_at = now_ms();
    let attachments = normalized_attachments(payload.get("attachments"), created_at);
    if !attachments.is_empty() {
        request.extra.insert(
            "runtime_generated_user_message".into(),
            json!({
                "id": payload["clientUserMessageId"],
                "message": payload["message"],
                "createdAt": created_at,
                "source": payload["source"],
                "attachments": attachments,
            }),
        );
    }
    inject_handoff_context_for_runtime(&retry.runtime, request, &retry.context_block);
}

impl RuntimeWorkRpcHandler {
    // Keep the failed attempt visible until workspace and model validation succeeds.
    pub(in crate::runtime_work::handler) fn commit_handoff_retry(
        &self,
        local_task_id: &str,
        retry: &HandoffRetryContext,
        payload: &Value,
    ) -> Result<(), AppIpcError> {
        let client_id = string_field(payload, "clientUserMessageId")
            .ok_or_else(|| AppIpcError::new("bad_request", "Missing retry message ID"))?;
        let prepared = self
            .store
            .prepare_handoff_segment_for_retry(
                local_task_id,
                (&retry.segment_id, &retry.expected_first_turn_id),
                &retry.launch_token,
                &retry.first_turn_id,
                Some(&client_id),
            )
            .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
        if !prepared {
            return Err(AppIpcError::new(
                "segment_conflict",
                "Handoff segment state changed before retry could start",
            ));
        }
        // Publish the replacement before the provider can emit response.created.
        self.emit_handoff_segment_updated(local_task_id, &retry.segment_id);
        Ok(())
    }

    /// Explicit recovery RPC (`runtime.tasks.handoff.retry`) for a segment in
    /// `recovery_required` or `failed` state (Clause #1 / P0-1).
    pub(in crate::runtime_work::handler) async fn retry_handoff_segment(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(
            &task_id,
            runtime_session_id_from_payload(&payload).as_deref(),
        )?;
        let segment_id = string_field(&payload, "segmentId")
            .or_else(|| string_field(&payload, "segment_id"))
            .ok_or_else(|| AppIpcError::new("bad_request", "segmentId is required"))?;
        let local_task_id = self.canonical_local_task_id(&task_id);
        let gate = self.task_send_gate(&local_task_id);
        let _guard = gate.lock().await;

        let link = self
            .store
            .get_task_summary(&local_task_id)
            .ok_or_else(|| AppIpcError::new("not_found", "runtime task was not found"))?;
        if link.running
            || self.is_busy_local_task(&local_task_id)
            || self.is_queued_local_task(&local_task_id)
        {
            return Err(AppIpcError::new(
                "task_busy",
                "Task already has an active or queued turn; cannot retry handoff segment",
            ));
        }
        let active = self
            .store
            .active_handoff_segment(&local_task_id)
            .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
            .ok_or_else(|| AppIpcError::new("not_found", "handoff segment was not found"))?;
        let expected_first_turn_id = payload["expectedFirstTurnId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AppIpcError::new("bad_request", "expectedFirstTurnId is required"))?;
        if active.segment_id != segment_id
            || active.first_turn_id.as_deref() != Some(expected_first_turn_id)
        {
            return Err(AppIpcError::new(
                "segment_conflict",
                "Only the current handoff attempt can be retried",
            ));
        }
        if !matches!(
            active.execution_state,
            HandoffExecutionState::RecoveryRequired | HandoffExecutionState::Failed
        ) {
            return Err(AppIpcError::new(
                "invalid_state",
                format!(
                    "Handoff segment is in '{}' state and does not require recovery",
                    active.execution_state.as_str()
                ),
            ));
        }
        if active.native_session_id.is_some() {
            return Err(AppIpcError::new(
                "already_bound",
                "This handoff segment already bound a native session; send a regular follow-up message instead",
            ));
        }
        if let Some(reason) = self
            .store
            .read_task(&local_task_id, is_handoff_restricted_task)
            .flatten()
        {
            return Err(AppIpcError::new("handoff_not_allowed", reason));
        }
        if link
            .interaction_status
            .as_deref()
            .is_some_and(|status| !status.trim().is_empty())
        {
            return Err(AppIpcError::new(
                "pending_interaction",
                "Resolve pending approvals or questions before retrying handoff segment",
            ));
        }

        let persisted_permission_profile =
            super::policy::retry_permission_profile(&link, active.handoff_meta.as_ref())?;
        // Always mint a fresh `first_turn_id`, `launch_token`, and `clientUserMessageId`
        // so retried Claude Code / ACP outcomes never collide with a failed attempt's
        // `runtime_work_message_operations` or `runtime_work_portable_turns` keys.
        let new_launch_token = self.new_handoff_launch_token()?;
        let first_turn_id = uuid::Uuid::new_v4().to_string();
        let retry_client_msg_id = format!("handoff-retry-{}", uuid::Uuid::new_v4());

        // Rebuild routing from the live client, but the content belongs to the
        // accepted turn. Never substitute a new composer draft for a failed send.
        let storage_error =
            |error: std::io::Error| AppIpcError::new("storage_error", error.to_string());
        let input = self
            .store
            .handoff_retry_input(&local_task_id, &segment_id)
            .map_err(storage_error)?;
        let message = input["message"]
            .as_str()
            .ok_or_else(|| AppIpcError::new("storage_error", "Missing original handoff message"))?;
        let prompt = input
            .get("prompt")
            .filter(|p| !p.is_null())
            .ok_or_else(|| AppIpcError::new("storage_error", "Missing original handoff prompt"))?;
        let prev_seg = self
            .store
            .previous_handoff_segment(&local_task_id)
            .map_err(storage_error)?;
        let from_runtime = prev_seg
            .as_ref()
            .map(|seg| seg.runtime.as_str())
            .unwrap_or(link.runtime.as_str());
        let outgoing_label = prev_seg
            .as_ref()
            .map(|seg| seg.model_label.clone())
            .unwrap_or_else(|| task_model_label(&link));
        let mut recent_messages = self
            .store
            .read_frozen_handoff_messages(&local_task_id, HANDOFF_HISTORY_WINDOW * 2)
            .map_err(storage_error)?;
        if let Some(first_user) = self
            .store
            .read_first_user_message(&local_task_id)
            .map_err(storage_error)?
        {
            prepend_first_user_if_missing(&mut recent_messages, first_user);
        }
        let turns = extract_handoff_turns(&recent_messages, &outgoing_label);
        let git_summary = collect_workspace_git_summary(&link.workspace_path).await;
        // Re-verify mutable archive/interaction preconditions after async git I/O
        // before mutating segment state or retiring prior visible messages.
        self.check_live_handoff_eligibility(&local_task_id)?;
        let built = build_portable_handoff_context(
            &local_task_id,
            from_runtime,
            &outgoing_label,
            &active.handoff_reason,
            &turns,
            git_summary.as_ref(),
            configured_handoff_token_cap(),
        );
        let mut execution_request_val = if let Some(client_req) = payload
            .get("executionRequest")
            .or_else(|| payload.get("execution_request"))
            .filter(|v| v.is_object())
        {
            if let Some(shell_type) = client_req
                .get("bot")
                .and_then(Value::as_array)
                .and_then(|bots| bots.first())
                .and_then(|bot| bot.get("shell_type"))
                .and_then(Value::as_str)
            {
                let shell_matches = match active.runtime.as_str() {
                    "codex" => shell_type.eq_ignore_ascii_case("codex"),
                    "claude_code" => shell_type.eq_ignore_ascii_case("claudecode"),
                    "acp" => {
                        !shell_type.eq_ignore_ascii_case("codex")
                            && !shell_type.eq_ignore_ascii_case("claudecode")
                    }
                    _ => true,
                };
                if !shell_matches {
                    return Err(AppIpcError::new(
                        "handoff_runtime_mismatch",
                        format!(
                            "Retry executionRequest shell_type '{shell_type}' does not match target segment runtime '{}'",
                            active.runtime
                        ),
                    ));
                }
            }
            client_req.clone()
        } else {
            let mut rebuilt = runtime_event_request_from_link(&link);
            rebuilt.subtask_id = first_turn_id.clone();
            rebuilt.new_session = true;
            rebuilt.device_id = Some(self.device_id.clone());
            let target_shell = match active.runtime.as_str() {
                "claude_code" => "ClaudeCode",
                "acp" => "ACP",
                _ => "Codex",
            };
            if let Some(first_bot) = rebuilt
                .bot
                .as_array_mut()
                .and_then(|bots| bots.first_mut())
                .and_then(Value::as_object_mut)
            {
                first_bot.insert("shell_type".to_owned(), json!(target_shell));
            } else {
                rebuilt.bot = json!([{ "shell_type": target_shell }]);
            }
            serde_json::to_value(rebuilt)
                .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
        };
        // A retry is bound to the committed segment's executable and mode.
        if active.runtime == "claude_code" {
            let request = execution_request_val.as_object_mut().ok_or_else(|| {
                AppIpcError::new("bad_request", "Invalid Claude Code retry request")
            })?;
            let (executable, mode) = active
                .claude_retry_settings()
                .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
            for (key, alias, saved) in [
                (
                    "runtime_executable_path",
                    "runtimeExecutablePath",
                    executable,
                ),
                ("claude_permission_mode", "claudePermissionMode", mode),
            ] {
                request.remove(key);
                request.remove(alias);
                if let Some(value) = saved {
                    request.insert(key.to_owned(), Value::from(value));
                }
            }
        }
        let fields = execution_request_val
            .as_object_mut()
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid handoff retry request"))?;
        for key in [
            "additionalContext",
            "additional_context",
            "attachments",
            "attachmentIds",
            "attachment_ids",
        ] {
            fields.remove(key);
        }
        fields.insert("prompt".to_owned(), prompt.clone());
        let mut retry_payload = json!({
            "taskId": local_task_id,
            "message": message,
            "runtime": active.runtime,
            "clientUserMessageId": retry_client_msg_id,
            "source": { "source": "handoff_retry" },
            "executionRequest": execution_request_val,
        });
        for key in ["attachments", "attachmentIds"] {
            if let Some(items) = input.get(key).filter(|value| !value.is_null()) {
                if !items.is_array() {
                    return Err(AppIpcError::new(
                        "storage_error",
                        "Invalid original handoff attachments",
                    ));
                }
                retry_payload[key] = items.clone();
            }
        }
        if let Some(context) = input.get("additionalContext") {
            if !context.is_object() {
                return Err(AppIpcError::new(
                    "storage_error",
                    "Invalid original handoff context",
                ));
            }
            retry_payload["additionalContext"] = context.clone();
        }
        if let Some(mut addr) = payload.get("address").filter(|v| v.is_object()).cloned() {
            if let Some(obj) = addr.as_object_mut() {
                obj.insert("taskId".to_owned(), json!(local_task_id));
                obj.insert("runtime".to_owned(), json!(active.runtime));
            }
            retry_payload["address"] = addr;
        }
        if let Some(model_sel) = link.runtime_handle.get("modelSelection").or_else(|| {
            active
                .handoff_meta
                .as_ref()
                .and_then(|meta| meta.get("modelSelection"))
                .filter(|v| v.is_object())
        }) {
            retry_payload["modelSelection"] = model_sel.clone();
        }
        if let Some(model_opts) = active
            .handoff_meta
            .as_ref()
            .and_then(|meta| meta.get("modelOptions"))
            .filter(|v| v.is_object())
        {
            retry_payload["modelOptions"] = model_opts.clone();
        }
        if let Some(ref inst) = active.provider_instance_id {
            retry_payload["providerInstanceId"] = json!(inst);
        }
        if let Some(ref rev) = active.provider_revision {
            retry_payload["providerRevision"] = json!(rev);
        }
        // Never trust client-supplied `verifiedScopeGeneration`. Derive verified
        // `(account_scope, generation)` server-side against the authenticated backend
        // session and the task's persisted sync enrollment (P0-2).
        let portable_scope = self
            .store
            .sync_enrollment(&local_task_id)
            .map_err(storage_error)?
            .and_then(|enrolled_scope| {
                self.verified_portable_scope()
                    .filter(|(scope, _)| scope == &enrolled_scope)
            });

        let persisted_model_selection = active
            .handoff_meta
            .as_ref()
            .and_then(|meta| meta.get("modelSelection"))
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| {
                link.runtime_handle
                    .get("modelSelection")
                    .filter(|v| !v.is_null())
                    .cloned()
            });
        let persisted_model_options = active
            .handoff_meta
            .as_ref()
            .and_then(|meta| meta.get("modelOptions"))
            .and_then(Value::as_object)
            .cloned();
        let retry_ctx = HandoffRetryContext {
            segment_id: active.segment_id.clone(),
            expected_first_turn_id: expected_first_turn_id.to_owned(),
            runtime: active.runtime.clone(),
            launch_token: new_launch_token.clone(),
            first_turn_id,
            context_block: built.context_block,
            provider_instance_id: active.provider_instance_id.clone(),
            provider_revision: active.provider_revision.clone(),
            permission_profile: persisted_permission_profile,
            model_selection: persisted_model_selection,
            model_options: persisted_model_options,
        };
        let result = self
            .send_message_with_activity_checks(
                retry_payload,
                crate::runtime_work::handler::tasks::MessageSendContext::for_handoff_retry(
                    retry_ctx,
                    portable_scope,
                ),
            )
            .await;
        match result {
            Ok(mut receipt) => {
                let accepted = receipt
                    .get("accepted")
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| {
                        receipt
                            .get("success")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                    });
                if !accepted {
                    self.finish_handoff_segment_fenced(
                        &local_task_id,
                        &segment_id,
                        HandoffExecutionState::Failed,
                        None,
                        &new_launch_token,
                    );
                } else if let Some(obj) = receipt.as_object_mut() {
                    obj.entry("clientUserMessageId".to_owned())
                        .or_insert_with(|| json!(retry_client_msg_id));
                }
                Ok(receipt)
            }
            Err(err) => {
                self.finish_handoff_segment_fenced(
                    &local_task_id,
                    &segment_id,
                    HandoffExecutionState::Failed,
                    None,
                    &new_launch_token,
                );
                Err(err)
            }
        }
    }
}

pub(super) fn original_input(
    request: &ExecutionRequest,
    payload: &Value,
) -> Result<Value, AppIpcError> {
    let mut content = json!({
        "prompt": request.prompt,
        "message": payload.get("message").and_then(Value::as_str).map(str::to_owned)
            .unwrap_or_else(|| crate::runtime_work::util::prompt_text(&request.prompt)),
    });
    for (key, submitted) in [
        (
            "attachments",
            request
                .extra
                .get("attachments")
                .or_else(|| payload.get("attachments")),
        ),
        (
            "attachmentIds",
            payload
                .get("attachmentIds")
                .or_else(|| request.extra.get("attachmentIds")),
        ),
    ] {
        if let Some(value) = submitted.filter(|v| !v.is_null()) {
            let items = value
                .as_array()
                .ok_or_else(|| AppIpcError::new("bad_request", "Invalid handoff attachments"))?;
            if !items.is_empty() {
                content[key] = value.clone();
            }
        }
    }
    if let Some(context) = request
        .extra
        .get("additionalContext")
        .or_else(|| request.extra.get("additional_context"))
        .filter(|v| !v.is_null())
    {
        let mut entries = context
            .as_object()
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid handoff context"))?
            .clone();
        entries.remove(api_context::PORTABLE_HANDOFF_CONTEXT_KEY);
        entries.remove(api_context::CONTEXT_KEY);
        if !entries.is_empty() {
            content["additionalContext"] = Value::Object(entries);
        }
    }
    Ok(content)
}
