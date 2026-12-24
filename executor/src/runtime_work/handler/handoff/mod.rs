// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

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
        build_portable_handoff_context, collect_workspace_git_summary,
        configured_handoff_token_cap, extract_handoff_turns,
    },
    store::{
        HandoffCommitOutcome, HandoffCommitRequest, HandoffExecutionState,
        HandoffInitialSegmentSeed, HandoffSegmentRecord,
    },
};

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

fn handoff_request_fingerprint(
    task_id: &str,
    target: &ParsedHandoffTarget,
    message: &str,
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
        "message": message,
    });
    if let Some(path) = claude_executable {
        input["runtimeExecutablePath"] = json!(path);
    }
    if let Some(mode) = claude_mode {
        input["claudePermissionMode"] = json!(mode);
    }
    super::command_journal::command_fingerprint(task_id, &target.runtime, &input)
}

pub(super) fn prepend_first_user_if_missing(messages: &mut Vec<Value>, first_user: Value) {
    let first_id = first_user.get("id").and_then(Value::as_str);
    let already_present = first_id.is_some_and(|id| {
        messages
            .iter()
            .any(|m| m.get("id").and_then(Value::as_str) == Some(id))
    });
    if !already_present {
        messages.insert(0, first_user);
    }
}

// Timeline pages can split a turn between the prompt, progress and final answer.
// Project only after rejoining items, since projection assigns one ID per answer.
fn join_codex_history_pages(mut pages: Vec<Value>, superseded: &HashSet<String>) -> Option<Value> {
    let mut thread = pages.pop()?;
    let mut turns: Vec<Value> = Vec::new();
    let mut indexes = HashMap::<String, usize>::new();
    let oldest = thread["turns"].take();
    for page in
        std::iter::once(oldest).chain(pages.into_iter().rev().map(|mut page| page["turns"].take()))
    {
        let Value::Array(page) = page else {
            return None;
        };
        for mut turn in page {
            let id = string_field(&turn, "id")?;
            if superseded.contains(&id) {
                continue;
            }
            let Some(&index) = indexes.get(&id) else {
                indexes.insert(id, turns.len());
                turns.push(turn);
                continue;
            };
            let prior = &mut turns[index];
            let Value::Array(items) = turn["items"].take() else {
                return None;
            };
            let item_ids = items
                .iter()
                .map(|item| string_field(item, "id"))
                .collect::<Option<Vec<_>>>()?;
            super::command_items::merge_codex_turn_items(prior, items, &item_ids);
            for key in [
                "completedAt",
                "durationMs",
                "status",
                "error",
                "timelineCompleted",
            ] {
                if !turn[key].is_null() {
                    prior[key] = turn[key].take();
                }
            }
        }
    }
    thread["turns"] = Value::Array(turns);
    Some(thread)
}

impl RuntimeWorkRpcHandler {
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
        let segments = self
            .store
            .handoff_segments_for_task(&local_task_id)
            .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?;
        let active_segment_id = segments.last().map(|s| s.segment_id.clone());
        Ok(json!({
            "success": true,
            "taskId": local_task_id,
            "activeSegmentId": active_segment_id,
            "segments": segments,
        }))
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
        let user_message = crate::runtime_work::util::prompt_text(&request.prompt);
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
                    Some(
                        mode @ ("default" | "plan" | "acceptEdits" | "auto" | "bypassPermissions"),
                    ) => {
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
            &user_message,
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
                return Ok(HandoffPreparation::ShortCircuit(json!({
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
                    "taskId": local_task_id,
                    "runtime": existing.runtime,
                    "segment": existing,
                })));
            }
        }

        // Phase 1.2: Fail-closed eligibility checks.
        if let Some(reason) = is_handoff_restricted_task(link) {
            return Err(AppIpcError::new("handoff_not_allowed", reason));
        }
        if was_busy || link.running || self.is_queued_local_task(local_task_id) {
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
        let effective_permission_profile = target
            .permission_profile
            .clone()
            .or_else(|| policy::inherited_task_permission_profile(link));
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

        // Phase 1.4: Load outgoing history and workspace git state concurrently.
        // For Codex, fetch multi-page history ONCE for materialization and slice the
        // tail for bounded prompt context (eliminating duplicate Codex RPC batches).
        let (materialize_messages, active_messages, git_summary) =
            if is_codex_runtime(&link.runtime) {
                let (full_codex, git) = tokio::join!(
                    self.materialize_codex_segment_messages(link),
                    collect_workspace_git_summary(&link.workspace_path)
                );
                let full_codex = full_codex?;
                let active_slice = if full_codex.is_empty() {
                    self.fallback_messages_for_handoff(link, HANDOFF_HISTORY_WINDOW)
                } else {
                    let window_cap = HANDOFF_HISTORY_WINDOW * 2;
                    let start = full_codex.len().saturating_sub(window_cap);
                    let mut slice = full_codex[start..].to_vec();
                    // Multi-hop handoff out of a short Codex segment: backfill remaining
                    // context slots from prior frozen segments so earlier turns aren't dropped.
                    if link.handoff_count > 0 && slice.len() < window_cap {
                        let need = window_cap - slice.len();
                        let mut prior = self
                            .store
                            .read_frozen_handoff_messages(&link.local_task_id, need)
                            .unwrap_or_default();
                        prior.extend(slice);
                        slice = prior;
                    }
                    slice
                };
                // Only materialize freshly fetched Codex rows; never re-feed already-persisted
                // fallback SQLite rows back into `materialize_messages` (P2-3).
                (full_codex, active_slice, git)
            } else {
                let active = self.fallback_messages_for_handoff(link, HANDOFF_HISTORY_WINDOW);
                let git = collect_workspace_git_summary(&link.workspace_path).await;
                (Vec::new(), active, git)
            };
        let mut context_messages = active_messages;
        let first_user_from_materialized = is_codex_runtime(&link.runtime)
            && link.handoff_count == 0
            && !materialize_messages.is_empty();
        if first_user_from_materialized {
            if let Some(first_user) = materialize_messages
                .iter()
                .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                .cloned()
            {
                prepend_first_user_if_missing(&mut context_messages, first_user);
            }
        } else if let Ok(Some(first_user)) = self.store.read_first_user_message(&link.local_task_id)
        {
            prepend_first_user_if_missing(&mut context_messages, first_user);
        } else if let Some(first_user) = materialize_messages
            .iter()
            .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
            .cloned()
            .or_else(|| {
                link.runtime_handle["messages"].as_array().and_then(|arr| {
                    arr.iter()
                        .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                        .cloned()
                })
            })
        {
            prepend_first_user_if_missing(&mut context_messages, first_user);
        }
        let outgoing_label = task_model_label(link);
        let turns = extract_handoff_turns(&context_messages, &outgoing_label);
        let baseline_commit_oid = git_summary
            .as_ref()
            .and_then(|summary| summary.baseline_commit_oid.clone());
        let token_cap = configured_handoff_token_cap();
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
        let launch_token = format!("{}:{}", self.boot_id, uuid::Uuid::new_v4());
        let sync_account_scope = self.store.sync_enrollment(local_task_id).ok().flatten();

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
        persisted_exec_req.extra.remove("runtime_command_approval");
        persisted_exec_req.extra.remove("collaborationMode");
        api_context::strip_untrusted_portable_handoff_context(&mut persisted_exec_req.extra);
        if let Some(ref sel) = target.model_selection {
            persisted_exec_req
                .extra
                .insert("modelSelection".to_owned(), sel.clone());
        }
        let target_opts_for_persist = target
            .model_selection
            .as_ref()
            .and_then(|sel| sel.get("options").and_then(Value::as_object))
            .or(target.model_options.as_ref());
        if let Some(opts) = target_opts_for_persist {
            if let Some(approval) = opts
                .get("commandApproval")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                persisted_exec_req.extra.insert(
                    "runtime_command_approval".to_owned(),
                    Value::String(approval.to_owned()),
                );
            }
            if let Some(collab) = opts
                .get("collaborationMode")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                persisted_exec_req.extra.insert(
                    "collaborationMode".to_owned(),
                    Value::String(collab.to_owned()),
                );
            }
        }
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
        let task_metadata_patch = crate::runtime_work::store::HandoffTaskMetadataPatch {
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
            retry_input: serde_json::to_vec(&json!({
                "prompt": request.prompt,
                "message": payload["message"].as_str().unwrap_or(&user_message),
                "attachments": request.extra.get("attachments").or_else(||payload.get("attachments")),
                "attachmentIds": payload.get("attachmentIds"),
            })).map_err(|error|AppIpcError::new("storage_error",error.to_string()))?,
            handoff_meta: {
                let mut meta = serde_json::to_value(&built.metadata).ok();
                if let Some(obj) = meta.as_mut().and_then(Value::as_object_mut) {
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
                }
                meta
            },
            sync_account_scope,
            materialize_messages,
            task_metadata_patch: Some(task_metadata_patch),
            now_ms: commit_now_ms,
        };

        let segment = match self
            .store
            .commit_handoff_segment(commit_req)
            .map_err(|error| AppIpcError::new("storage_error", error.to_string()))?
        {
            HandoffCommitOutcome::Committed { segment, .. } => segment,
            HandoffCommitOutcome::Replayed(existing) => {
                return Ok(HandoffPreparation::ShortCircuit(json!({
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
                    "taskId": local_task_id,
                    "runtime": existing.runtime,
                    "segment": existing,
                })));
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

        // Post-commit cleanup: discard old parked ACP session & cancel in-flight supervisor.
        if link.runtime == "acp" {
            if let (Some(old_instance), Some(old_rev)) = (
                string_field(&link.runtime_handle, "providerInstanceId"),
                string_field(&link.runtime_handle, "providerRevision"),
            ) {
                self.live_acp_sessions
                    .discard_task(&old_instance, &old_rev, local_task_id);
            }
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
        if let Some(ref sel) = target.model_selection {
            payload["modelSelection"] = sel.clone();
            request
                .extra
                .insert("modelSelection".to_owned(), sel.clone());
        }
        let target_opts = target
            .model_selection
            .as_ref()
            .and_then(|sel| sel.get("options").and_then(Value::as_object))
            .or(target.model_options.as_ref());
        if let Some(opts) = target_opts {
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

    /// Never replace the visible segment with a partial page sequence.
    async fn materialize_codex_segment_messages(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<Vec<Value>, AppIpcError> {
        let incomplete = || {
            AppIpcError::new("handoff_history_incomplete",
            "Could not read the complete Codex history. The original conversation is unchanged.")
        };
        const MAX_MATERIALIZE_PAGES: usize = 10;
        const MATERIALIZE_CODEX_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
        let Some(thread_id) = runtime_session_id_from_link(link) else {
            return Ok(Vec::new());
        };
        let codex_client = self
            .conversation_history_client(link)
            .map_err(|_| incomplete())?;
        let prefer_rollout_history = super::queries::uses_rollout_history(link);
        let deadline = tokio::time::Instant::now() + MATERIALIZE_CODEX_TIMEOUT;
        let mut pages = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors: HashSet<String> = HashSet::new();
        for page_index in 0..MAX_MATERIALIZE_PAGES {
            let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now())
            else {
                return Err(incomplete());
            };
            let Ok(Ok(page)) = tokio::time::timeout(
                remaining,
                load_codex_transcript(
                    &codex_client,
                    CodexTranscriptRequest {
                        thread_id: &thread_id,
                        cursor: cursor.as_deref(),
                        limit: CODEX_TRANSCRIPT_PAGE_SIZE,
                        direction: CodexTranscriptDirection::Descending,
                        full_content: false,
                        bounded_items: true,
                        prefer_rollout_history,
                        include_context_usage: false,
                    },
                ),
            )
            .await
            else {
                return Err(incomplete());
            };
            pages.push(page.thread);
            let Some(next_cursor) = page.before_cursor.filter(|c| !c.trim().is_empty()) else {
                break;
            };
            if page_index + 1 == MAX_MATERIALIZE_PAGES || !seen_cursors.insert(next_cursor.clone())
            {
                return Err(incomplete());
            }
            cursor = Some(next_cursor);
        }
        let superseded = self
            .store
            .read_task(&link.local_task_id, |task| {
                superseded_transcript_turn_ids(&task.runtime_handle)
            })
            .ok_or_else(incomplete)?;
        let mut thread = join_codex_history_pages(pages, &superseded).ok_or_else(incomplete)?;
        normalize_overload_recovery_thread(&mut thread, &link.runtime_handle);
        let mut out = transcript_messages(&thread, &self.device_id);
        let rows = self
            .store
            .read_task_presentations(&link.local_task_id)
            .map_err(|_| incomplete())?;
        let presentations = filter_presentations_for_codex_thread(
            if rows.is_empty() {
                user_message_presentations(link)
            } else {
                rows
            },
            &thread_id,
        );
        if !presentations.is_empty() {
            bind_native_user_presentations(&mut out, &presentations);
        }
        // Namespace materialized Codex message/turn IDs with the outgoing thread ID so
        // fresh Codex threads on later hops (`Codex -> Claude -> Codex`) never collide
        // with prior segments' per-thread IDs (`turn-1`, `item-1`), while keeping
        // `clientUserMessageId` untouched for presentation and divider binding.
        let prefix = format!("{thread_id}:");
        for msg in &mut out {
            if let Some(obj) = msg.as_object_mut() {
                if let Some(id) = obj.get("id").and_then(Value::as_str).map(str::to_owned) {
                    if !id.starts_with(&prefix) {
                        obj.insert("id".to_owned(), Value::String(format!("{prefix}{id}")));
                    }
                }
                if let Some(tid) = obj.get("turnId").and_then(Value::as_str).map(str::to_owned) {
                    if !tid.starts_with(&prefix) {
                        obj.insert("turnId".to_owned(), Value::String(format!("{prefix}{tid}")));
                    }
                }
            }
        }
        Ok(out)
    }

    fn fallback_messages_for_handoff(&self, link: &RuntimeTaskLink, limit: usize) -> Vec<Value> {
        // `link` may come from `continuation_snapshot()`, which strips `runtime_handle["messages"]`.
        // Read the bounded recent tail directly from SQLite first, falling back to in-memory
        // `runtime_handle["messages"]` only when running against a non-SQLite store.
        let selected = self
            .store
            .read_recent_messages(&link.local_task_id, limit * 2)
            .unwrap_or_default();
        if !selected.is_empty() {
            return selected;
        }
        let msgs = link.runtime_handle["messages"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let start = msgs.len().saturating_sub(limit * 2);
        msgs[start..].to_vec()
    }

    fn emit_handoff_event(
        &self,
        local_task_id: &str,
        segment: &HandoffSegmentRecord,
        segments: Option<&[HandoffSegmentRecord]>,
    ) {
        let Some(link) = self.store.get_task_summary(local_task_id) else {
            return;
        };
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

    pub(in crate::runtime_work::handler) fn finish_handoff_segment_fenced(
        &self,
        local_task_id: &str,
        segment_id: &str,
        state: HandoffExecutionState,
        native_session_id: Option<&str>,
        expected_launch_token: &str,
    ) -> bool {
        let updated = self
            .store
            .finish_handoff_segment_first_turn_fenced(
                local_task_id,
                segment_id,
                state,
                native_session_id,
                expected_launch_token,
            )
            .unwrap_or(false);
        if updated {
            self.emit_handoff_segment_updated(local_task_id, segment_id);
        }
        updated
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
            None => p
                .get("turnId")
                .and_then(Value::as_str)
                .is_none_or(|turn_id| !explicit_turns.contains(turn_id)),
        })
        .collect()
}
