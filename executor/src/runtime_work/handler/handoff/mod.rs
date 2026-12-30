// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

mod history;
mod policy;
#[cfg(test)]
mod policy_tests;
mod recovery;
mod retry;
#[cfg(test)]
mod tests;

pub(in crate::runtime_work::handler) use policy::parse_handoff_target;
use policy::{is_handoff_restricted_task, task_model_label};
pub(in crate::runtime_work::handler) use retry::{
    apply_handoff_retry_to_request, HandoffRetryContext,
};

use super::*;
use crate::runtime_work::{
    api_context,
    portable_handoff::{
        apply_segment_label, build_portable_handoff_context, collect_workspace_git_summary,
        configured_handoff_token_cap, extract_handoff_turns, HandoffTranscript,
    },
    store::{
        HandoffCommitOutcome, HandoffCommitRequest, HandoffExecutionState,
        HandoffInitialSegmentSeed, HandoffSegmentRecord, HandoffTaskMetadataPatch,
    },
};

fn apply_handoff_options(
    request: &mut ExecutionRequest,
    selection: Option<&Value>,
    options: Option<&serde_json::Map<String, Value>>,
) {
    request.extra.remove("runtime_command_approval");
    request.extra.remove("collaborationMode");
    let selected = selection
        .and_then(|sel| sel.get("options"))
        .and_then(Value::as_object);
    // Match the composer's target-only overlay. Never inherit the source reviewer's grant.
    let option = |key: &str| {
        selected
            .and_then(|map| map.get(key))
            .or_else(|| options.and_then(|map| map.get(key)))
    };
    crate::runtime_work::util::apply_runtime_command_approval(
        request,
        option("commandApproval")
            .filter(|value| value.as_str().is_some_and(|s| !s.trim().is_empty())),
        option("permissionMode").is_some() || option("permission_mode").is_some(),
    );
    if let Some(collab) = selected
        .or(options)
        .and_then(|opts| opts.get("collaborationMode"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        request
            .extra
            .insert("collaborationMode".into(), Value::String(collab.to_owned()));
    }
}

pub(in crate::runtime_work::handler) const HANDOFF_TARGET_KEY: &str = "handoffTarget";
pub(in crate::runtime_work::handler) const HANDOFF_SEGMENT_ID_EXTRA: &str = "handoffSegmentId";
pub(in crate::runtime_work::handler) const HANDOFF_FIRST_TURN_EXTRA: &str = "handoffFirstTurn";
pub(super) const HANDOFF_HISTORY_WINDOW: usize = 24;

#[derive(Clone, Debug, Default)]
pub(in crate::runtime_work::handler) struct ParsedHandoffTarget {
    pub(in crate::runtime_work::handler) expected_segment_id: Option<String>,
    pub(in crate::runtime_work::handler) runtime: String,
    pub(in crate::runtime_work::handler) provider_instance_id: Option<String>,
    pub(in crate::runtime_work::handler) model_selection: Option<Value>,
    pub(in crate::runtime_work::handler) model_options: Option<serde_json::Map<String, Value>>,
    pub(in crate::runtime_work::handler) permission_profile: Option<Value>,
    pub(in crate::runtime_work::handler) model_label: String,
    pub(in crate::runtime_work::handler) reason: String,
}

#[derive(Debug)]
pub(in crate::runtime_work::handler) enum HandoffPreparation {
    /// Committed a new segment; continue to Phase 3.
    Launch { runtime: String, segment_id: String },
    /// Idempotent replay of an already-committed handoff request — return immediately.
    ShortCircuit(Value),
}

pub(super) fn inject_handoff_context_for_runtime(
    _runtime: &str,
    request: &mut ExecutionRequest,
    context_block: &str,
) {
    if context_block.trim().is_empty() {
        return;
    }
    // Inject uniformly via `additionalContext["wework.portable.handoff"]` for Codex,
    // Claude Code (streamed over stdin JSON), and ACP (prepended in `acp_turns.rs`).
    // Keeping it out of `request.system_prompt` ensures `store_runtime_execution_request`
    // never persists ~48KB of one-shot handoff context into `runtime_handle`.
    api_context::inject_portable_handoff_context(request, context_block);
}

fn validate_handoff_goal(runtime: &str, input: &Value) -> Result<(), AppIpcError> {
    if runtime == "acp" && input.get("initialGoal").is_some() {
        return Err(AppIpcError::new(
            "handoff_not_allowed",
            "ACP does not support Goal mode. Choose a tool that supports Goals or leave Goal mode before switching.",
        ));
    }
    Ok(())
}

fn handoff_request_fingerprint(
    task_id: &str,
    target: &ParsedHandoffTarget,
    content: &Value,
    claude_executable: Option<&str>,
    claude_mode: Option<&str>,
) -> String {
    let mut input = json!({
        "expectedSegmentId": target.expected_segment_id,
        "runtime": target.runtime,
        "providerInstanceId": target.provider_instance_id,
        "modelSelection": target.model_selection,
        "modelOptions": target.model_options,
        "permissionProfile": target.permission_profile,
        "message": content["message"],
    });
    // Preserve the identity of plain text sends made by older builds.
    if content["prompt"] != content["message"] {
        input["prompt"] = content["prompt"].clone();
    }
    for key in [
        "attachments",
        "attachmentIds",
        "additionalContext",
        "initialGoal",
    ] {
        if let Some(value) = content.get(key) {
            input[key] = value.clone();
        }
    }
    if let Some(path) = claude_executable {
        input["runtimeExecutablePath"] = json!(path);
    }
    if let Some(mode) = claude_mode {
        input["claudePermissionMode"] = json!(mode);
    }
    super::command_journal::command_fingerprint(task_id, &target.runtime, &input)
}

#[derive(Default)]
struct ContextWindow {
    messages: Vec<Value>,
    first_user: Option<Value>,
    earlier_messages: usize,
}

impl ContextWindow {
    fn into_transcript(mut self) -> HandoffTranscript {
        if let Some(first) = self.first_user {
            let present = first["id"].as_str().is_some_and(|id| {
                self.messages
                    .iter()
                    .any(|m| m["role"] == "user" && m["id"] == id)
            });
            if !present {
                self.messages.insert(0, first);
                self.earlier_messages = self.earlier_messages.saturating_sub(1);
            }
        }
        extract_handoff_turns(&self.messages, self.earlier_messages)
    }
}

#[cfg(test)]
use history::join_codex_history_pages;

impl RuntimeWorkRpcHandler {
    async fn sqlite_handoff_context(
        &self,
        task: &str,
        limit: usize,
        frozen_only: bool,
        token_cap: usize,
    ) -> Result<ContextWindow, AppIpcError> {
        let store = self.store.clone();
        let task = task.to_owned();
        crate::runtime_work::transcript_work::run(move |cancel| {
            let storage_error =
                |err: std::io::Error| AppIpcError::new("storage_error", err.to_string());
            let (messages, earlier_messages) = store
                .read_handoff_context_tail(&task, limit, frozen_only, token_cap)
                .map_err(storage_error)?;
            cancel.check()?;
            let first = store
                .read_first_user_message(&task)
                .map_err(storage_error)?;
            Ok(ContextWindow {
                messages,
                first_user: first,
                earlier_messages,
            })
        })
        .await
    }

    fn check_live_handoff_eligibility(&self, id: &str) -> Result<(), AppIpcError> {
        self.store
            .read_task(id, |task| {
                if let Some(reason) = is_handoff_restricted_task(task) {
                    return Err(AppIpcError::new("handoff_not_allowed", reason));
                }
                if task
                    .interaction_status
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                {
                    return Err(AppIpcError::new(
                        "pending_interaction",
                        "Resolve pending approvals or questions before switching execution tools",
                    ));
                }
                Ok(())
            })
            .ok_or_else(|| AppIpcError::new("not_found", "runtime task was not found"))?
    }

    pub(in crate::runtime_work::handler) async fn list_handoff_segments(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(
            &task_id,
            runtime_session_id_from_payload(&payload).as_deref(),
        )?;
        let local_task_id = self.canonical_local_task_id(&task_id);
        self.reconcile_handoff_before_read(&local_task_id);
        let segments = if payload["activeOnly"] == true {
            self.store
                .active_handoff_segment(&local_task_id)
                .map(|active| active.into_iter().collect())
        } else {
            let sequences = payload
                .get("segmentSeqs")
                .map(|value| {
                    value
                        .as_array()
                        .filter(|seqs| {
                            seqs.len() <= 48
                                && seqs.iter().all(|seq| seq.as_i64().is_some_and(|n| n >= 0))
                        })
                        .map(Vec::as_slice)
                        .ok_or_else(|| {
                            AppIpcError::new(
                                "bad_request",
                                "Expected at most 48 non-negative segment numbers",
                            )
                        })
                })
                .transpose()?;
            self.store
                .handoff_segments_for_task(&local_task_id, sequences)
        }
        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
        let active_segment_id = segments.last().map(|s| s.segment_id.clone());
        Ok(json!({
            "success": true,
            "taskId": local_task_id,
            "activeSegmentId": active_segment_id,
            "segments": segments,
        }))
    }

    // Retry keeps the original client ID on the segment, but queues a new
    // attempt. Never give the old sender a queue position for that attempt.
    fn queued_handoff_position(&self, segment: &HandoffSegmentRecord) -> Option<usize> {
        if segment.execution_state != HandoffExecutionState::Running || segment.ended_at.is_some() {
            return None;
        }
        let client = segment.source_client_message_id.as_deref()?;
        let turn_id = segment.first_turn_id.as_deref()?;
        let token = segment.launch_token.as_deref()?;
        if token.split_once(':').map(|(owner, _)| owner) != Some(self.boot_id.as_str()) {
            return None;
        }
        let scheduler = self
            .turn_scheduler
            .lock()
            .expect("runtime turn scheduler lock should not be poisoned");
        let position = scheduler.queued_position(&segment.task_id)?;
        let request = &scheduler.queued_turns[position].request;
        let queued_client = request
            .extra
            .get("client_user_message_id")
            .or_else(|| request.extra.get("runtime_command_id"))?
            .as_str()?
            .trim();
        (client == queued_client
            && request.subtask_id == turn_id
            && super::providers::handoff_launch(request)
                == Some((segment.segment_id.as_str(), token)))
        .then_some(position + 1)
    }

    fn handoff_replay(&self, existing: &HandoffSegmentRecord) -> HandoffPreparation {
        let mut receipt = json!({
            "success": true,
            "accepted": matches!(
                existing.execution_state,
                HandoffExecutionState::Running | HandoffExecutionState::Completed
            ),
            "replayed": true,
            "recoveryRequired": matches!(
                existing.execution_state,
                HandoffExecutionState::PendingLaunch | HandoffExecutionState::RecoveryRequired
            ) || (existing.execution_state == HandoffExecutionState::Failed
                && existing.native_session_id.is_none()),
            "deviceId": self.device_id,
            "taskId": existing.task_id,
            "runtime": existing.runtime,
            "segment": existing,
        });
        if let Some(position) = self.queued_handoff_position(existing) {
            receipt["status"] = json!("queued");
            receipt["queuePosition"] = json!(position);
        }
        HandoffPreparation::ShortCircuit(receipt)
    }

    /// Runs Phase 1 (Prepare — read-only) and Phase 2 (Commit — single SQLite transaction)
    /// under `task_send_gate`. Caller executes Phase 3 (Spawn) only on `HandoffPreparation::Launch`.
    pub(in crate::runtime_work::handler) async fn prepare_and_commit_handoff(
        &self,
        local_task_id: &str,
        link: &RuntimeTaskLink,
        target: &ParsedHandoffTarget,
        payload: &mut Value,
        request: &mut ExecutionRequest,
        was_busy: bool,
    ) -> Result<HandoffPreparation, AppIpcError> {
        let retry_input = retry::original_input(request, payload)?;
        let client_msg_id = string_field(payload, "clientUserMessageId")
            .or_else(|| string_field(payload, "client_user_message_id"))
            .or_else(|| string_field(payload, "commandId"));
        let mut claude_executable = None;
        let mut claude_mode = None;
        if target.runtime == "claude_code" {
            if let Some(path) = request.extra.get("runtime_executable_path") {
                let path = path
                    .as_str()
                    .map(str::trim)
                    .filter(|path| !path.is_empty())
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Invalid Claude Code executable")
                    })?;
                claude_executable = Some(path.to_owned());
            }
            if let Some(mode) = request.extra.get("claude_permission_mode") {
                match mode.as_str() {
                    Some(mode) if HandoffTaskMetadataPatch::valid_claude_mode(mode) => {
                        claude_mode = Some(mode.to_owned());
                    }
                    _ => {
                        return Err(AppIpcError::new(
                            "bad_request",
                            "Invalid Claude Code permission mode",
                        ))
                    }
                }
            }
        }

        let fingerprint = handoff_request_fingerprint(
            local_task_id,
            target,
            &retry_input,
            claude_executable.as_deref(),
            claude_mode.as_deref(),
        );

        // Phase 1.1: Idempotency & fingerprint check BEFORE mutating anything.
        if let Some(ref client_id) = client_msg_id {
            if let Some(existing) = self
                .store
                .handoff_segment_by_client_message(local_task_id, client_id)
                .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
            {
                if existing.request_fingerprint.as_deref() != Some(fingerprint.as_str()) {
                    return Err(AppIpcError::new(
                        "idempotency_conflict",
                        "The message ID was already used for a different handoff target or payload",
                    ));
                }
                // P0-1 hard rule: ordinary send_message replay NEVER silently relaunches
                // a `pending_launch` or `recovery_required` segment. Return current state.
                return Ok(self.handoff_replay(&existing));
            }
        }

        // Exclude compaction only for a new switch, never for a receipt replay.
        let gate = self.task_send_gate(local_task_id);
        let _transition = gate.try_session_transition()?;
        // Phase 1.2: Fail-closed eligibility checks.
        if let Some(reason) = is_handoff_restricted_task(link) {
            return Err(AppIpcError::new("handoff_not_allowed", reason));
        }
        validate_handoff_goal(&target.runtime, &retry_input)?;
        if was_busy
            || link.running
            || self.is_queued_local_task(local_task_id)
            || self.has_stored_sequence_steps(local_task_id).await?
        {
            return Err(AppIpcError::new(
                "task_busy",
                "Wait for the current turn and queued messages to finish before switching execution tools",
            ));
        }
        if link
            .interaction_status
            .as_deref()
            .is_some_and(|status| !status.trim().is_empty())
        {
            return Err(AppIpcError::new(
                "pending_interaction",
                "Resolve pending approvals or questions before switching execution tools",
            ));
        }

        // Phase 1.3: Server-side resolve and pin target ACP provider revision (never trust client).
        // A fresh segment uses the target's billing choice, never the outgoing instance.
        let resolved_provider_revision = if target.runtime == "acp" {
            let target_payload = json!({
                "providerInstanceId": target.provider_instance_id,
                "modelSelection": target.model_selection,
                "modelOptions": target.model_options,
            });
            let (_, revision) = self
                .resolve_new_task_provider(&target.runtime, &target_payload, request)?
                .ok_or_else(|| AppIpcError::new("bad_request", "providerInstanceId is required"))?;
            if revision == super::providers::antigravity::catalog::MANAGED_REVISION {
                let _ = self.managed_antigravity_provider()?;
            }
            Some(revision)
        } else {
            None
        };
        // Inherit the outgoing task's saved permission restriction across both
        // post-handoff and Segment 0 sources when `permissionProfile` is omitted,
        // and fail closed on runtimes (`acp`, `claude_code`) that cannot enforce
        // `:read-only` / `:workspace` sandboxes.
        let effective_permission_profile = match &target.permission_profile {
            Some(profile) => Some(profile.clone()),
            None => policy::inherited_task_permission_profile(link)?,
        };
        if matches!(target.runtime.as_str(), "acp" | "claude_code")
            && effective_permission_profile
                .as_ref()
                .is_some_and(|profile| {
                    profile.as_str() != Some(CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE)
                })
        {
            return Err(AppIpcError::new(
                "unsupported_execution_policy",
                format!(
                    "{} handoff currently supports only full-access execution permissions",
                    if target.runtime == "acp" {
                        "ACP"
                    } else {
                        "Claude Code"
                    }
                ),
            ));
        }

        let source_revision = self.retry_stopped_terminals_before_handoff(link).await?;
        let (export, git_summary) = tokio::join!(
            self.materialize_codex_segment_messages(link),
            collect_workspace_git_summary(&link.workspace_path)
        );
        let history::Export {
            prepared,
            mut tail,
            first_user,
            earlier_messages,
        } = export?;
        let token_cap = configured_handoff_token_cap();
        let from_native = !tail.is_empty();
        let mut window = if from_native && link.handoff_count == 0 {
            ContextWindow::default()
        } else {
            self.sqlite_handoff_context(
                &link.local_task_id,
                HANDOFF_HISTORY_WINDOW * 2 - tail.len(),
                from_native,
                token_cap,
            )
            .await?
        };
        let outgoing_label = task_model_label(link);
        // Only the live native export and a never-switched task unambiguously
        // belong to the outgoing tool. SQLite labels earlier segments by ordinal.
        if link.handoff_count == 0 {
            for message in &mut window.messages {
                apply_segment_label(message, &outgoing_label);
            }
        }
        for message in &mut tail {
            apply_segment_label(message, &outgoing_label);
        }
        window.messages.extend(tail);
        window.first_user = window.first_user.or(first_user);
        window.earlier_messages += earlier_messages;
        let turns = window.into_transcript();
        let baseline_commit_oid = git_summary
            .as_ref()
            .and_then(|summary| summary.baseline_commit_oid.clone());
        let built = build_portable_handoff_context(
            local_task_id,
            &link.runtime,
            &outgoing_label,
            &target.reason,
            &turns,
            git_summary.as_ref(),
            token_cap,
        );
        let outgoing_session = super::providers::stored_session_id(link).map(str::to_owned);
        let fallback_msg_count = link.runtime_handle["messages"]
            .as_array()
            .map_or(0, Vec::len);
        let outgoing_end_ordinal = i64::try_from(fallback_msg_count)
            .ok()
            .and_then(|len| len.checked_sub(1));
        let new_start_ordinal = outgoing_end_ordinal.map(|ord| ord + 1).or(Some(0));
        let new_segment_id = format!("seg-{}", uuid::Uuid::new_v4());
        // Unconditionally mint a fresh `first_turn_id` per committed handoff so
        // `runtime_work_message_operations` (`{task}:user:{subtask_id}`) and live
        // turn IDs can never collide across multi-hop (`A -> B -> A -> B`) handoffs.
        let first_turn_id = uuid::Uuid::new_v4().to_string();
        request.subtask_id = first_turn_id.clone();
        let launch_token = self.new_handoff_launch_token()?;

        let commit_now_ms = now_ms();
        // Re-verify mutable task preconditions after Phase 1.4 async I/O (`materialize_codex_segment_messages`
        // and `collect_workspace_git_summary`) so a concurrent archive or pending interaction
        // cannot slip past Phase 1.2 checks (TOCTOU guard).
        self.check_live_handoff_eligibility(local_task_id)?;
        // Build a surgical handoff-only patch (never overwriting concurrent supervisor/revision/
        // title updates) persisted atomically inside the Phase 2 SQLite IMMEDIATE transaction.
        let mut persisted_exec_req = (*request).clone();
        persisted_exec_req.new_session = false;
        persisted_exec_req.inherited_sessions.clear();
        persisted_exec_req.bound_claude_session_id = None;
        persisted_exec_req.extra.remove("modelSelection");
        persisted_exec_req.extra.remove("model_selection");
        persisted_exec_req.extra.remove("providerInstanceId");
        persisted_exec_req.extra.remove("providerRevision");
        persisted_exec_req
            .extra
            .remove("runtime_permission_profile");
        persisted_exec_req.extra.remove("runtimePermissionProfile");
        api_context::strip_untrusted_portable_handoff_context(&mut persisted_exec_req.extra);
        if let Some(ref sel) = target.model_selection {
            persisted_exec_req
                .extra
                .insert("modelSelection".to_owned(), sel.clone());
        }
        apply_handoff_options(
            &mut persisted_exec_req,
            target.model_selection.as_ref(),
            target.model_options.as_ref(),
        );
        if let Some(ref inst) = target.provider_instance_id {
            persisted_exec_req
                .extra
                .insert("providerInstanceId".to_owned(), json!(inst));
        }
        if let Some(ref rev) = resolved_provider_revision {
            persisted_exec_req
                .extra
                .insert("providerRevision".to_owned(), json!(rev));
        }
        if let Some(ref perm) = effective_permission_profile {
            persisted_exec_req
                .extra
                .insert("runtime_permission_profile".to_owned(), perm.clone());
        }
        let mut exec_req_holder = json!({});
        store_runtime_execution_request(&mut exec_req_holder, &persisted_exec_req);
        let task_metadata_patch = HandoffTaskMetadataPatch {
            source_revision,
            retain_goal_turns: link.has_goal_recovery(),
            runtime: target.runtime.clone(),
            provider_instance_id: target.provider_instance_id.clone(),
            provider_revision: resolved_provider_revision.clone(),
            model_selection: target.model_selection.clone(),
            permission_profile: effective_permission_profile.clone(),
            claude_executable,
            claude_mode,
            execution_request: exec_req_holder["executionRequest"].take(),
        };

        // Phase 2: Commit segment transition, task metadata update, and any Codex message
        // materialization atomically in a single SQLite IMMEDIATE transaction ONLY after CAS succeeds.
        let commit_req = HandoffCommitRequest {
            task_id: local_task_id.to_owned(),
            expected_segment_id: target.expected_segment_id.clone(),
            initial_segment: HandoffInitialSegmentSeed {
                segment_id: format!("seg-initial-{local_task_id}"),
                runtime: link.runtime.clone(),
                provider_instance_id: string_field(&link.runtime_handle, "providerInstanceId"),
                provider_revision: string_field(&link.runtime_handle, "providerRevision"),
                model_label: outgoing_label,
                native_session_id: outgoing_session.clone(),
                baseline_commit_oid: baseline_commit_oid.clone(),
                start_ordinal: Some(0),
                end_ordinal: outgoing_end_ordinal,
                started_at: link.created_at,
            },
            freeze_outgoing_session_id: outgoing_session,
            freeze_outgoing_end_ordinal: outgoing_end_ordinal,
            new_segment_id: new_segment_id.clone(),
            new_runtime: target.runtime.clone(),
            new_provider_instance_id: target.provider_instance_id.clone(),
            new_provider_revision: resolved_provider_revision.clone(),
            new_model_label: target.model_label.clone(),
            baseline_commit_oid,
            new_start_ordinal,
            source_client_message_id: client_msg_id,
            request_fingerprint: fingerprint,
            first_turn_id: first_turn_id.clone(),
            launch_token: launch_token.clone(),
            handoff_reason: target.reason.clone(),
            retry_input: serde_json::to_vec(&retry_input)
                .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?,
            handoff_meta: {
                let mut meta = serde_json::to_value(&built.metadata)
                    .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
                let obj = meta
                    .as_object_mut()
                    .ok_or_else(|| AppIpcError::new("storage_error", "Invalid handoff metadata"))?;
                if let Some(ref perm) = effective_permission_profile {
                    obj.insert("permissionProfile".to_owned(), perm.clone());
                }
                if let Some(ref sel) = target.model_selection {
                    obj.insert("modelSelection".to_owned(), sel.clone());
                }
                if let Some(ref opts) = target.model_options {
                    if !opts.is_empty() {
                        obj.insert("modelOptions".to_owned(), Value::Object(opts.clone()));
                    }
                }
                Some(meta)
            },
            #[cfg(test)]
            materialize_messages: Vec::new(),
            task_metadata_patch: Some(task_metadata_patch),
            now_ms: commit_now_ms,
        };

        // Keep the send gate through commit, including cancellation. A detached
        // blocking task could publish after the caller has released the gate.
        let bulk = prepared.bulk();
        let publish = || {
            self.with_handoff_delivery(&gate, || {
                #[cfg(test)]
                if let Some(hook) = gate.before_handoff_publish.lock().unwrap().take() {
                    hook();
                }
                let outcome = self.store.publish_handoff(commit_req, prepared);
                if matches!(&outcome, Ok(HandoffCommitOutcome::Committed { .. }))
                    && is_codex_runtime(&link.runtime)
                {
                    if let Some(thread) = runtime_session_id_from_link(link) {
                        self.retire_handoff_thread_route(local_task_id, &thread);
                    }
                }
                outcome
            })
        };
        let outcome = if bulk
            && tokio::runtime::Handle::current().runtime_flavor()
                == tokio::runtime::RuntimeFlavor::MultiThread
        {
            tokio::task::block_in_place(publish)
        } else {
            publish()
        };
        let outcome =
            outcome.map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
        let segment = match outcome {
            HandoffCommitOutcome::Committed { segment, .. } => segment,
            HandoffCommitOutcome::Replayed(existing) => {
                return Ok(self.handoff_replay(&existing));
            }
            HandoffCommitOutcome::IdempotencyConflict => {
                return Err(AppIpcError::new(
                    "idempotency_conflict",
                    "The message ID was already used for a different handoff request",
                ));
            }
            HandoffCommitOutcome::SegmentConflict { actual_segment_id } => {
                return Err(AppIpcError::new(
                    "segment_conflict",
                    format!(
                        "Conversation segment changed before handoff (current: {})",
                        actual_segment_id.as_deref().unwrap_or("initial")
                    ),
                ));
            }
            HandoffCommitOutcome::TaskRestricted(reason) => {
                return Err(AppIpcError::new("handoff_not_allowed", reason));
            }
            HandoffCommitOutcome::PendingInteraction => {
                return Err(AppIpcError::new(
                    "pending_interaction",
                    "Resolve pending approvals or questions before switching execution tools",
                ));
            }
        };

        if link.runtime == "acp" {
            if let (Some(old_instance), Some(old_rev)) = (
                string_field(&link.runtime_handle, "providerInstanceId"),
                string_field(&link.runtime_handle, "providerRevision"),
            ) {
                self.live_acp_sessions
                    .discard_task(&old_instance, &old_rev, local_task_id);
            }
        }
        // Handoff clears `thread_id`; move any thread-keyed sidebar pin/order to `local_task_id`
        // so non-Codex targets and unbound Codex handoff turns retain their sidebar placement.
        if let Some(previous_key) = super::sidebar::sidebar_task_id(link)
            .filter(|previous| *previous != local_task_id)
            .map(str::to_owned)
        {
            let store = self.store.clone();
            let task_id = local_task_id.to_owned();
            let _ = tokio::task::spawn_blocking(move || {
                super::sidebar::reconcile_sidebar_task_keys_for_store(
                    &store,
                    &task_id,
                    &[Some(previous_key.as_str())],
                );
            })
            .await;
        }
        self.cancel_in_flight_supervisor(local_task_id);

        // Apply target runtime, model, provider, and session isolation to the outgoing
        // request BEFORE cloning for redacted persistence so `runtime_handle["executionRequest"]`
        // never retains stale outgoing `bound_claude_session_id` or provider/model metadata.
        request.new_session = true;
        request.inherited_sessions.clear();
        request.bound_claude_session_id = None;
        request.extra.remove("modelSelection");
        request.extra.remove("model_selection");
        request.extra.remove("providerInstanceId");
        request.extra.remove("providerRevision");
        request.extra.remove("runtime_permission_profile");
        request.extra.remove("runtimePermissionProfile");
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
        if let Some(ref sel) = target.model_selection {
            payload["modelSelection"] = sel.clone();
            request
                .extra
                .insert("modelSelection".to_owned(), sel.clone());
        }
        apply_handoff_options(
            request,
            target.model_selection.as_ref(),
            target.model_options.as_ref(),
        );
        if let Some(ref inst) = target.provider_instance_id {
            payload["providerInstanceId"] = json!(inst);
            request
                .extra
                .insert("providerInstanceId".to_owned(), json!(inst));
        }
        if let Some(ref rev) = resolved_provider_revision {
            payload["providerRevision"] = json!(rev);
            request
                .extra
                .insert("providerRevision".to_owned(), json!(rev));
        }
        if let Some(ref perm) = effective_permission_profile {
            request
                .extra
                .insert("runtime_permission_profile".to_owned(), perm.clone());
        }
        payload["runtime"] = json!(target.runtime);

        // Stamp transient first-turn handoff keys only on the in-flight execution request.
        request.extra.insert(
            HANDOFF_SEGMENT_ID_EXTRA.to_owned(),
            Value::String(segment.segment_id.clone()),
        );
        request
            .extra
            .insert(HANDOFF_FIRST_TURN_EXTRA.to_owned(), Value::Bool(true));
        request
            .extra
            .insert("handoffLaunchToken".to_owned(), Value::String(launch_token));

        // Inject bounded portable handoff context without mutating user-visible text.
        inject_handoff_context_for_runtime(&target.runtime, request, &built.context_block);

        // Keep segment in `pending_launch` until `tasks.rs` confirms Phase 3 scheduling succeeded.
        // Broadcast handoff event so connected UI refreshes segment divider & active tool.
        self.emit_handoff_committed(local_task_id, &segment);

        Ok(HandoffPreparation::Launch {
            runtime: target.runtime.clone(),
            segment_id: segment.segment_id,
        })
    }

    fn emit_handoff_event(
        &self,
        local_task_id: &str,
        segment: &HandoffSegmentRecord,
        segments: Option<&[HandoffSegmentRecord]>,
    ) {
        let Some(mut link) = self.store.get_task_summary(local_task_id) else {
            return;
        };
        let project_index = CodexGlobalProjectIndex::load();
        super::sidebar::apply_sidebar_task_pin(&mut link, |task_id| {
            project_index.pinned_thread_order(task_id)
        });
        let mut request = runtime_event_request_from_link(&link);
        request.subtask_id = format!("handoff-{}", segment.segment_id);
        request.device_id = Some(self.device_id.clone());
        let mut payload = json!({
            "segment": segment,
            "task": self.local_task_json_with_permissions(link),
        });
        if let Some(segments) = segments {
            payload["segments"] = json!(segments);
        }
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            "runtime.task.handoff",
            local_task_id,
            &request,
            payload,
        );
    }

    fn emit_handoff_committed(&self, local_task_id: &str, segment: &HandoffSegmentRecord) {
        // A switch only changes the outgoing and incoming segments. A viewer
        // missing earlier events obtains the full history on its next initial page.
        match self.store.previous_handoff_segment(local_task_id) {
            Ok(Some(previous)) if previous.segment_seq + 1 == segment.segment_seq => {
                self.emit_handoff_event(local_task_id, segment, Some(&[previous, segment.clone()]));
            }
            _ => self.emit_handoff_event(local_task_id, segment, None),
        }
    }

    pub(in crate::runtime_work::handler) fn fail_handoff_launch(
        &self,
        task: &str,
        segment: &str,
        token: &str,
    ) {
        match self.store.settle_unfinished_handoff(
            task,
            segment,
            token,
            HandoffExecutionState::Failed,
        ) {
            Ok(settled) if settled.changed => {
                if let Some(cleared_thread) = settled.cleared_thread_id.as_deref() {
                    let handler = self.clone();
                    let task_id = task.to_owned();
                    let segment_id = segment.to_owned();
                    self.schedule_sidebar_task_key_reconcile_then(
                        task,
                        &[Some(cleared_thread)],
                        move || handler.emit_handoff_segment_updated(&task_id, &segment_id),
                    );
                } else {
                    self.emit_handoff_segment_updated(task, segment);
                }
            }
            Ok(_) => (),
            Err(error) => log_executor_event(
                "Failed to record handoff launch failure",
                &[("task_id", task.to_owned()), ("error", error.to_string())],
            ),
        }
    }

    pub(in crate::runtime_work::handler) fn emit_handoff_segment_updated(
        &self,
        local_task_id: &str,
        segment_id: &str,
    ) {
        let Ok(Some(segment)) = self.store.handoff_segment_by_id(local_task_id, segment_id) else {
            return;
        };
        self.emit_handoff_event(local_task_id, &segment, None);
    }
}

/// Filters user-message presentations for a specific Codex thread while preferring
/// explicit `sessionThreadId == Some(thread_id)` entries over legacy untagged
/// (`sessionThreadId == None`) entries that share the same per-thread `turnId`.
pub(in crate::runtime_work::handler) fn filter_presentations_for_codex_thread(
    presentations: Vec<Value>,
    thread_id: &str,
) -> Vec<Value> {
    let mut explicit_turns = HashSet::new();
    for p in &presentations {
        if p.get("sessionThreadId").and_then(Value::as_str) == Some(thread_id) {
            if let Some(turn_id) = p.get("turnId").and_then(Value::as_str) {
                explicit_turns.insert(turn_id.to_owned());
            }
        }
    }
    presentations
        .into_iter()
        .filter(|p| match p.get("sessionThreadId").and_then(Value::as_str) {
            Some(sid) => sid == thread_id,
            None => {
                p.get("runtimeGuidance").and_then(Value::as_bool) == Some(true)
                    || p.get("guidance").and_then(Value::as_bool) == Some(true)
                    || p.get("turnId")
                        .and_then(Value::as_str)
                        .is_none_or(|turn_id| !explicit_turns.contains(turn_id))
            }
        })
        .collect()
}
