// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
use super::context_compaction::context_compaction_outcome;
use super::context_compaction::wait_for_context_compaction;
use super::stand_in_task_permissions::{InitialStandInPermissions, StandInPermissionAdmission};
use super::stand_in_tasks::ScopedFollowupAdmission;
use super::turns::{ControlAccountScope, StandInPermissionSource, TurnAdmission};
use super::*;
use crate::runtime_work::conversation_sessions::PENDING_ISSUE_START;

#[path = "fork_recovery.rs"]
mod fork_recovery;
pub(super) use fork_recovery::{ArchivedForkCleanupState, ArchivedForkDeletion};
#[path = "startup_recovery.rs"]
mod startup_recovery;
use fork_recovery::{fork_thread_not_found, ForkDispatchReceipt, ForkReceipt, ForkReceiptState};

pub(super) enum OwnerMessage {
    Direct,
    Interrupt,
    AuthenticatedControl(ControlAccountScope),
}

#[derive(Default)]
struct MessageSendContext {
    activity: bool,
    owner_message: Option<OwnerMessage>,
    from_event: bool,
    prepared: Option<PreparedQuestionReply>,
    portable_scope: Option<(String, String)>,
    stand_in_admission: Option<StandInSendAdmission>,
}

enum StandInSendAdmission {
    RetryRole {
        attempt: u64,
        use_saved_permissions: bool,
    },
    ScopedFollowup(ScopedFollowupAdmission),
}

struct AbortRoleDispatch(tokio::task::AbortHandle);

impl Drop for AbortRoleDispatch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

enum MessageDispatch {
    Completed(Value),
    RecoverFailedSession {
        link: Option<Box<RuntimeTaskLink>>,
        payload: Value,
        input: TaskStartInput,
        owner_message: Option<OwnerMessage>,
        local_task_id: String,
    },
}

#[derive(Clone)]
pub(super) enum TaskStartInput {
    Owner,
    Activity,
    PersonalControl(ControlAccountScope),
    Other,
}

impl TaskStartInput {
    pub(super) fn from_message(activity: bool, owner_input: bool) -> Self {
        if activity {
            Self::Activity
        } else if owner_input {
            Self::Owner
        } else {
            Self::Other
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn create_collaboration_dispatch(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        if payload.get("dispatchKind").and_then(Value::as_str) != Some("collaboration_group") {
            return Err(AppIpcError::new(
                "bad_request",
                "collaboration dispatch kind is required",
            ));
        }
        let dispatch_task_id = string_field(&payload, "dispatchTaskId")
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "collaboration dispatch task identity is required",
                )
            })?;
        let mut manager_request = payload
            .get("managerRuntimeRequest")
            .cloned()
            .filter(Value::is_object)
            .ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "collaboration manager Runtime request is required",
                )
            })?;
        let claimed_dispatch_task_id = id_field(&manager_request, "taskId")
            .or_else(|| id_field(&manager_request, "localTaskId"))
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "collaboration manager task identity is required",
                )
            })?;
        if claimed_dispatch_task_id != dispatch_task_id {
            return Err(AppIpcError::new(
                "bad_request",
                "collaboration manager must run inside the claimed dispatch",
            ));
        }
        let manager_task_id = format!("{dispatch_task_id}-manager-initial");
        let coordinator_identity = execution_request(&manager_request)
            .as_ref()
            .and_then(super::project_coordination_execution::capture_identity);
        let server_dispatched = payload["dispatchProtocolVersion"] == 2;
        let member_profiles = payload["memberRuntimeProfiles"]
            .as_array()
            .filter(|p| !p.is_empty());
        if !server_dispatched && member_profiles.is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "collaboration member Runtime profiles are required",
            ));
        }
        detach_collaboration_manager_from_backend_execution(&mut manager_request, &manager_task_id);
        let manager_context = string_field(&manager_request, "message")
            .or_else(|| string_field(&manager_request, "content"))
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "collaboration manager context is required")
            })?;
        {
            let manager_request_object = manager_request
                .as_object_mut()
                .expect("validated collaboration manager request");
            manager_request_object.insert(
                "collaborationDispatch".to_owned(),
                json!({"taskId": dispatch_task_id}),
            );
            let runtime_handle = manager_request_object
                .entry("runtimeHandle")
                .or_insert_with(|| json!({}));
            if !runtime_handle.is_object() {
                *runtime_handle = json!({});
            }
            if let Some(identity) = coordinator_identity {
                runtime_handle[super::project_coordination_execution::IDENTITY_KEY] = identity;
            }
            runtime_handle
                .as_object_mut()
                .expect("collaboration Runtime handle was normalized")
                .insert(
                    COLLABORATION_MANAGER_CONTEXT_KEY.to_owned(),
                    Value::String(manager_context),
                );
            runtime_handle
                .as_object_mut()
                .expect("collaboration Runtime handle was normalized")
                .insert(
                    "collaborationDispatchTaskId".to_owned(),
                    Value::String(dispatch_task_id),
                );
            if let Some(profiles) = member_profiles {
                runtime_handle["collaborationMemberRuntimeProfiles"] = json!(profiles);
            }
            if server_dispatched {
                runtime_handle["dispatchProtocolVersion"] = json!(2);
            }
        }
        self.create_task(manager_request).await
    }

    pub(super) async fn generate_friendly_title(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let source_title = string_field(&payload, "sourceTitle")
            .or_else(|| string_field(&payload, "source_title"))
            .ok_or_else(|| AppIpcError::new("bad_request", "sourceTitle is required"))?;
        let link = self.task_link_from_payload(&payload, false).await?;
        if link.title != source_title {
            log_executor_event(
                "friendly task title generation skipped",
                &[
                    ("local_task_id", link.local_task_id),
                    ("reason", "title_changed_before_generation".to_owned()),
                ],
            );
            return Ok(json!({"success": true, "skipped": true}));
        }
        let local_task_id = link.local_task_id.clone();
        let mut request = execution_request(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        request.extra.insert("enable_tools".into(), json!(false));
        let content = self.generate_text_for_request(request, false).await?;
        let Some(title) = normalize_friendly_title(&content) else {
            log_executor_event(
                "friendly task title generation failed",
                &[
                    ("local_task_id", local_task_id.clone()),
                    ("reason", "empty_model_output".to_owned()),
                ],
            );
            return Ok(json!({"success": false, "error": "friendly title was empty"}));
        };
        let mut latest_link = self.task_link_from_payload(&payload, false).await?;
        for _ in 0..25 {
            if latest_link.title != source_title {
                log_executor_event(
                    "friendly task title generation skipped",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("reason", "title_changed_during_generation".to_owned()),
                    ],
                );
                return Ok(json!({"success": true, "skipped": true}));
            }
            if !is_codex_runtime(&latest_link.runtime) || latest_link.thread_id.is_some() {
                break;
            }
            sleep(Duration::from_millis(200)).await;
            latest_link = self.task_link_from_payload(&payload, false).await?;
        }
        if latest_link.title != source_title {
            log_executor_event(
                "friendly task title generation skipped",
                &[
                    ("local_task_id", local_task_id.clone()),
                    ("reason", "title_changed_before_update".to_owned()),
                ],
            );
            return Ok(json!({"success": true, "skipped": true}));
        }
        if let Err(error) = self.sync_generated_issue_title(&latest_link, &title).await {
            log_executor_event(
                "generated Issue title update failed",
                &[
                    ("local_task_id", local_task_id.clone()),
                    ("error", error.message),
                ],
            );
        }
        let latest_link = self.commit_runtime_task_title(
            &latest_link.local_task_id,
            title.clone(),
            Some(&source_title),
        )?;
        if latest_link.title != title {
            return Ok(json!({"success": true, "skipped": true}));
        }
        if let Some(thread_id) = latest_link
            .thread_id
            .as_deref()
            .filter(|_| is_codex_runtime(&latest_link.runtime))
        {
            if let Err(error) = self
                .call_codex_thread_method(
                    "thread/name/set",
                    json!({"threadId": thread_id, "name": title}),
                )
                .await
            {
                log_executor_event(
                    "friendly task title generation failed",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("reason", "thread_name_update_failed".to_owned()),
                        ("error", error.clone()),
                    ],
                );
                return Ok(
                    json!({"success": false, "error": error, "titleApplied":true, "title":title}),
                );
            }
        }
        log_executor_event(
            "friendly task title generation completed",
            &[("local_task_id", local_task_id)],
        );
        Ok(json!({"success": true, "title": title}))
    }

    pub(super) fn commit_runtime_task_title(
        &self,
        task_id: &str,
        title: String,
        expected_title: Option<&str>,
    ) -> Result<RuntimeTaskLink, AppIpcError> {
        let updated = self
            .store
            .try_update_task_when(
                task_id,
                |current| expected_title.is_none_or(|expected| current.title == expected),
                |current| {
                    current.title = title.clone();
                    current.updated_at = now_ms();
                },
            )
            .map_err(|error| AppIpcError::new("task_state_update_failed", error.to_string()))?;
        let Some(link) = updated else {
            return self.store.get_task(task_id).ok_or_else(|| {
                AppIpcError::new("task_not_found", "Task was removed before its title update")
            });
        };
        self.project_runtime_link_status(&link);
        let request = runtime_event_request_from_link(&link);
        emit_response_event(
            &self.event_tx,
            &self.device_id,
            "runtime.task.title.updated",
            &link.local_task_id,
            &request,
            json!({"title": title}),
        );
        Ok(link)
    }

    pub(super) async fn fork_task_at_turn(
        &self,
        mut payload: Value,
        receipt_only: bool,
    ) -> Result<Value, AppIpcError> {
        for field in ["forkReceiptAckAbandoned", "forkRecoveryAbandon"] {
            if payload.get(field).is_some_and(|value| !value.is_boolean()) {
                return Err(AppIpcError::new(
                    "bad_request",
                    format!("{field} must be a boolean"),
                ));
            }
        }
        let keyed_receipt = ForkReceipt::keyed(&self.store, &payload)?;
        let acknowledges_abandoned = payload["forkReceiptAckAbandoned"] == true;
        let acknowledges_child = payload.get("forkReceiptAckChildId").is_some();
        if receipt_only && keyed_receipt.is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "Fork replay requires a keyed operation",
            ));
        }
        if acknowledges_child || acknowledges_abandoned {
            let receipt = keyed_receipt.ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "Fork acknowledgement requires an operation ID",
                )
            })?;
            let child_id = string_field(&payload, "forkReceiptAckChildId");
            if acknowledges_child && (child_id.is_none() || acknowledges_abandoned) {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Invalid fork acknowledgement",
                ));
            }
            let source_id = runtime_task_id(&payload)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
            self.require_device_task_address(
                &source_id,
                runtime_session_id_from_payload(&payload)
                    .or_else(|| runtime_session_id_from_payload(&payload["source"]))
                    .as_deref(),
            )?;
            let operation_guard = self
                .task_send_gate_for_canonical_id(&receipt.gate_key())
                .lock_owned()
                .await;
            // Hold the gate through the blocking retirement even if the
            // acknowledgement's IPC response is cancelled.
            let store = self.store.clone();
            return tokio::spawn(async move {
                let _operation_guard = operation_guard;
                if let Some(child_id) = child_id {
                    receipt.acknowledge(store, &child_id).await?;
                } else {
                    receipt.acknowledge_abandoned().await?;
                }
                Ok(json!({"success": true, "accepted": true}))
            })
            .await
            .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?;
        }
        if let Some(receipt) = keyed_receipt {
            let direct = runtime_session_id_from_payload(&payload);
            let nested = runtime_session_id_from_payload(&payload["source"]);
            if let Some(thread_id) = nested {
                if direct.as_ref().is_some_and(|id| id != &thread_id) {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "Fork source thread IDs do not match",
                    ));
                }
                // Check and resolve the same address used by the receipt
                // fingerprint when the caller supplies a nested source.
                if direct.is_none() {
                    payload["threadId"] = json!(thread_id);
                }
            }
            let source_id = runtime_task_id(&payload)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
            let requested_thread_id = runtime_session_id_from_payload(&payload);
            self.require_device_task_address(&source_id, requested_thread_id.as_deref())?;
            let requested_turn_id = fork_requested_turn(&payload)?;
            let operation_guard = self.try_lock_fork_operation(&receipt)?;
            let handler = self.clone();
            return tokio::spawn(async move {
                let _operation_guard = operation_guard;
                let state = receipt.read().await?;
                if let Some(result) = handler
                    .replay_terminal_fork(
                        &payload,
                        &source_id,
                        requested_thread_id.as_deref(),
                        &receipt,
                        state.as_ref(),
                    )
                    .await?
                {
                    return Ok(result);
                }
                let source = handler.task_link_from_payload(&payload, false).await?;
                let linked_thread_id = runtime_session_id_from_link(&source);
                if let Err(error) = require_fork_source_thread(
                    requested_thread_id.as_deref(),
                    linked_thread_id.as_deref(),
                ) {
                    if state.is_none()
                        && fork_recovery_token(&payload)?.is_none()
                        && payload["forkRecoveryAbandon"] != true
                    {
                        return Ok(fork_operation_failure(
                            &source,
                            &receipt,
                            "fork_not_dispatched",
                            &error.message,
                        ));
                    }
                    return Err(error);
                }
                require_codex_task_action(&source, "Forking at a previous turn")?;
                let source_thread_id =
                    require_fork_source_session(requested_thread_id.or(linked_thread_id))?;
                handler
                    .execute_fork_operation(
                        (source, source_thread_id),
                        (requested_turn_id, std::sync::OnceLock::new()),
                        payload,
                        &receipt,
                        state,
                        receipt_only,
                    )
                    .await
            })
            .await
            .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?;
        }
        let (source, source_thread_id) = self
            .active_fork_source(&payload, runtime_session_id_from_payload(&payload), false)
            .await?;
        let requested_turn_id = fork_requested_turn(&payload)?;
        let live_turn_id = std::sync::OnceLock::new();
        let Some(turn_id) = live_turn_id
            .get_or_init(|| resolve_fork_live_turn(&source, &requested_turn_id))
            .as_deref()
        else {
            return Ok(fork_turn_not_found());
        };
        let receipt = ForkReceipt::new(&self.store, &source, &source_thread_id, turn_id, &payload);
        let operation_guard = self.try_lock_fork_operation(&receipt)?;
        // A cancelled IPC request cannot cancel the native mutation or its
        // recovery record. Return the guard with the result so no other fork
        // of this intent can start until the RPC handler finalizes the response.
        let handler = self.clone();
        let (result, receipt, operation_guard) = tokio::spawn(async move {
            let state = receipt.read().await?;
            let result = handler
                .execute_fork_operation(
                    (source, source_thread_id),
                    (requested_turn_id, live_turn_id),
                    payload,
                    &receipt,
                    state,
                    receipt_only,
                )
                .await;
            Ok::<_, AppIpcError>((result, receipt, operation_guard))
        })
        .await
        .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))??;
        if !result.as_ref().is_ok_and(|v| v["accepted"] == true) {
            return result;
        }
        // The legacy caller has no operation ID. Preserve its existing
        // intentional repeat semantics after an accepted result is available.
        // A keyed receipt stays until its caller acknowledges acceptance.
        tokio::spawn(async move {
            let _operation_guard = operation_guard;
            let mut value = result?;
            if let Err(error) = receipt.retire().await {
                log_executor_event(
                    "accepted fork receipt cleanup failed",
                    &[("error", error.message.clone())],
                );
                let message = match value["setupError"].as_str() {
                    Some(previous) => format!("{previous}; {}", error.message),
                    None => error.message,
                };
                value["setupError"] = json!(message);
            }
            Ok(value)
        })
        .await
        .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?
    }

    async fn active_fork_source(
        &self,
        payload: &Value,
        requested_thread_id: Option<String>,
        keyed: bool,
    ) -> Result<(RuntimeTaskLink, String), AppIpcError> {
        let source = self.task_link_from_payload(payload, false).await?;
        require_codex_task_action(&source, "Forking at a previous turn")?;
        let linked_thread_id = runtime_session_id_from_link(&source);
        if keyed {
            require_fork_source_thread(
                requested_thread_id.as_deref(),
                linked_thread_id.as_deref(),
            )?;
        }
        let source_thread_id =
            require_fork_source_session(requested_thread_id.or(linked_thread_id))?;
        Ok((source, source_thread_id))
    }

    async fn replay_terminal_fork(
        &self,
        payload: &Value,
        source_id: &str,
        requested_thread_id: Option<&str>,
        receipt: &ForkReceipt,
        state: Option<&ForkReceiptState>,
    ) -> Result<Option<Value>, AppIpcError> {
        let saved_parent = match state {
            Some(
                ForkReceiptState::Committed {
                    source_thread_id: Some(thread_id),
                    turn_id: Some(_),
                    ..
                }
                | ForkReceiptState::Child {
                    source_thread_id: Some(thread_id),
                    turn_id: Some(_),
                    ..
                },
            ) => Some(thread_id.as_str()),
            Some(
                ForkReceiptState::Abandoned
                | ForkReceiptState::CleanupFinished { .. }
                | ForkReceiptState::Deleted { .. },
            ) => None,
            _ => return Ok(None),
        };
        let confirmed_recovery = fork_recovery_token(payload)?;
        if payload["forkRecoveryAbandon"] == true {
            if confirmed_recovery.is_none() {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Closing a fork attempt requires its exact confirmation",
                ));
            }
            if !matches!(state, Some(ForkReceiptState::Abandoned)) {
                return Err(AppIpcError::new(
                    "fork_recovery_required",
                    "The pending fork has changed. Review it again before retrying.",
                ));
            }
        }
        require_fork_source_thread(requested_thread_id, saved_parent)?;
        if requested_thread_id.is_none() && saved_parent.is_some() {
            self.require_device_task_address(source_id, saved_parent)?;
        }
        // Terminal replay only needs the original source address for the response.
        // A rebound source may now refer to a different native conversation.
        let expected_parent = requested_thread_id.or(saved_parent);
        let addressed_source = self
            .store
            .get_task_summary(source_id)
            .or_else(|| self.local_task_by_thread_id(source_id))
            .filter(|source| {
                expected_parent.is_none_or(|parent| {
                    runtime_session_id_from_link(source).as_deref() == Some(parent)
                })
            });
        if matches!(state, Some(ForkReceiptState::Child { .. }))
            && addressed_source
                .as_ref()
                .is_some_and(|source| source.status != "archived")
        {
            // The active path can verify this Child without native discovery.
            return Ok(None);
        }
        let source = addressed_source
            .or_else(|| saved_parent.and_then(|thread_id| self.local_task_by_thread_id(thread_id)))
            .unwrap_or_else(|| {
                RuntimeTaskLink::new_pending(
                    source_id.to_owned(),
                    workspace_path(payload)
                        .or_else(|| workspace_path(&payload["source"]))
                        .unwrap_or_default(),
                    source_id.to_owned(),
                )
            });
        require_codex_task_action(&source, "Forking at a previous turn")?;
        require_fork_source_thread(
            expected_parent,
            runtime_session_id_from_link(&source).as_deref(),
        )?;
        match state {
            Some(ForkReceiptState::Committed {
                thread_id,
                source_thread_id: Some(parent),
                turn_id: Some(turn),
            }) => self
                .replay_committed_fork(&source, thread_id, parent, turn, receipt)
                .await
                .map(Some),
            Some(ForkReceiptState::Child {
                thread_id,
                source_thread_id: Some(parent),
                turn_id: Some(turn),
            }) => {
                // A durable link can still have a Child receipt, including
                // on Windows after a successful legacy index replacement.
                let _child_guard = self.task_send_gate(thread_id).lock_owned().await;
                if self.confirm_deleted_fork_child(thread_id, true).await? {
                    return self
                        .record_deleted_fork_response(&source, thread_id, receipt)
                        .await
                        .map(Some);
                }
                let link = self
                    .durable_fork_child_link(thread_id, parent, turn)
                    .await?;
                Ok(link.map(|link| self.fork_result(&source, &link, receipt, None, None)))
            }
            Some(ForkReceiptState::CleanupFinished { thread_id }) => self
                .replay_cleaned_fork(&source, thread_id, receipt)
                .await
                .map(Some),
            Some(ForkReceiptState::Deleted { thread_id }) => {
                fork_deleted_response(&source, thread_id, receipt, &self.device_id).map(Some)
            }
            Some(ForkReceiptState::Abandoned) => {
                Ok(Some(fork_abandoned_response(&source, receipt)))
            }
            _ => Ok(None),
        }
    }

    fn try_lock_fork_operation(
        &self,
        receipt: &ForkReceipt,
    ) -> Result<super::collection::TaskSendGuard, AppIpcError> {
        self.task_send_gate_for_canonical_id(&receipt.gate_key())
            .try_lock_owned()
            .map_err(|_| AppIpcError::new("fork_in_progress", "This fork is already in progress"))
    }

    async fn execute_fork_operation(
        &self,
        source: (RuntimeTaskLink, String),
        turn: (String, std::sync::OnceLock<Option<String>>),
        payload: Value,
        receipt: &ForkReceipt,
        state: Option<ForkReceiptState>,
        receipt_only: bool,
    ) -> Result<Value, AppIpcError> {
        let (source, source_thread_id) = source;
        let (requested_turn_id, live_turn_id) = turn;
        log_executor_event(
            "runtime task fork starting",
            &[
                ("local_task_id", source.local_task_id.clone()),
                ("source_thread_id", source_thread_id.clone()),
                ("requested_turn_id", requested_turn_id.clone()),
            ],
        );
        let resolve_live_turn = || {
            live_turn_id
                .get_or_init(|| resolve_fork_live_turn(&source, &requested_turn_id))
                .as_deref()
        };
        let confirmed_recovery = fork_recovery_token(&payload)?;
        let abandon = payload["forkRecoveryAbandon"] == true;
        if abandon && (confirmed_recovery.is_none() || receipt.operation_id().is_none()) {
            return Err(AppIpcError::new(
                "bad_request",
                "Closing a fork attempt requires its exact confirmation",
            ));
        }
        let pending_child = match state {
            Some(ForkReceiptState::Creating {
                recovery_token,
                turn_id,
            }) => {
                let turn_unavailable = |confirmed: bool| {
                    let saved_turn = turn_id.as_deref();
                    if let Some(live) = indexed_codex_turn_id(&source, &requested_turn_id) {
                        return saved_turn.is_some_and(|saved| saved != live);
                    }
                    // A legacy value lookup can only match the submitted ID
                    // itself. Defer that scan until a retry is confirmed.
                    saved_turn.is_some_and(|saved| saved != requested_turn_id)
                        || source.runtime_handle["turnIdsBySubtask"]
                            .as_object()
                            .is_none_or(|aliases| aliases.is_empty())
                        || (confirmed && resolve_live_turn().is_none())
                };
                if let Some(confirmed) = confirmed_recovery {
                    if recovery_token.as_deref() != Some(confirmed) {
                        return Err(AppIpcError::new(
                            "fork_recovery_required",
                            "The pending fork has changed. Review it again before retrying.",
                        ));
                    }
                    if abandon {
                        receipt.write(&ForkReceiptState::Abandoned).await?;
                        return Ok(fork_abandoned_response(&source, receipt));
                    }
                    if turn_unavailable(true) {
                        return Ok(fork_recovery_response(
                            &source,
                            receipt,
                            confirmed,
                            "fork_recovery_turn_unavailable",
                            "The original reply is no longer available for forking.",
                        ));
                    }
                    if receipt_only {
                        return Ok(fork_model_required(&source, receipt));
                    }
                    // The caller explicitly confirmed that this exact attempt
                    // has no surviving native child. A new attempt gets a new token.
                    receipt.retire().await?;
                    None
                } else {
                    let token = match recovery_token {
                        Some(token) => token,
                        None => {
                            // Upgrade a legacy ambiguous receipt without dispatching.
                            let token = receipt.recovery_token().to_owned();
                            receipt
                                .write(&ForkReceiptState::Creating {
                                    recovery_token: Some(token.clone()),
                                    turn_id: turn_id.clone(),
                                })
                                .await?;
                            token
                        }
                    };
                    let (code, message) = if turn_unavailable(false) {
                        (
                            "fork_recovery_turn_unavailable",
                            "The original reply is no longer available for forking.",
                        )
                    } else {
                        (
                            "fork_recovery_required",
                            "The prior native fork outcome is unknown. Confirm that no child exists before retrying.",
                        )
                    };
                    return Ok(fork_recovery_response(
                        &source, receipt, &token, code, message,
                    ));
                }
            }
            Some(ForkReceiptState::Abandoned) => {
                return Ok(fork_abandoned_response(&source, receipt));
            }
            _ if abandon => {
                return Err(AppIpcError::new(
                    "fork_recovery_required",
                    "The pending fork has changed. Review it again before retrying.",
                ));
            }
            Some(ForkReceiptState::Committed {
                thread_id,
                source_thread_id: receipt_source,
                turn_id: receipt_turn,
            }) => {
                if receipt_source
                    .as_deref()
                    .is_some_and(|id| id != source_thread_id)
                {
                    return Err(AppIpcError::new(
                        "fork_recovery_required",
                        "Pending fork parent does not match the request",
                    ));
                }
                // The fingerprint is bound to the submitted alias. The receipt
                // records its native turn before that alias can be edited.
                let Some(last_turn_id) = receipt_source
                    .as_ref()
                    .and(receipt_turn)
                    .or_else(|| resolve_live_turn().map(str::to_owned))
                else {
                    return Ok(fork_turn_not_found());
                };
                return self
                    .replay_committed_fork(
                        &source,
                        &thread_id,
                        &source_thread_id,
                        &last_turn_id,
                        receipt,
                    )
                    .await;
            }
            Some(ForkReceiptState::CleanupFinished { thread_id }) => {
                return self.replay_cleaned_fork(&source, &thread_id, receipt).await;
            }
            Some(ForkReceiptState::Deleted { thread_id }) => {
                return fork_deleted_response(&source, &thread_id, receipt, &self.device_id);
            }
            state
                if confirmed_recovery.is_some()
                    && (receipt.operation_id().is_none() || state.is_none()) =>
            {
                return Err(AppIpcError::new(
                    "fork_recovery_required",
                    "The pending fork has changed. Review it again before retrying.",
                ));
            }
            Some(ForkReceiptState::Child {
                thread_id,
                source_thread_id: receipt_source,
                turn_id: receipt_turn,
            }) => {
                if thread_id.trim().is_empty() || thread_id == source_thread_id {
                    return Err(AppIpcError::new(
                        "storage_error",
                        "Invalid fork recovery receipt",
                    ));
                }
                if receipt_source
                    .as_deref()
                    .is_some_and(|id| id != source_thread_id)
                {
                    return Err(AppIpcError::new(
                        "fork_recovery_required",
                        "Pending fork parent does not match the request",
                    ));
                }
                let child_guard = self.task_send_gate(&thread_id).lock_owned().await;
                if self.confirm_deleted_fork_child(&thread_id, true).await? {
                    return self
                        .record_deleted_fork_response(&source, &thread_id, receipt)
                        .await;
                }
                if self.store.is_deleted_archived_task_id(&thread_id) {
                    return Err(AppIpcError::new(
                        "fork_recovery_required",
                        format!("Pending fork {thread_id} was deleted"),
                    ));
                }
                let saved_turn = if let Some((receipt_source, receipt_turn)) =
                    receipt_source.zip(receipt_turn)
                {
                    // A failed receipt promotion can leave Child after the
                    // exact link is durable. Recover it without native I/O.
                    let link = self
                        .durable_fork_child_link(&thread_id, &receipt_source, &receipt_turn)
                        .await?;
                    if let Some(link) = link {
                        return Ok(self.fork_result(&source, &link, receipt, None, None));
                    }
                    Some(receipt_turn)
                } else {
                    None
                };
                Some((thread_id, child_guard, saved_turn))
            }
            None => {
                if resolve_live_turn().is_none() {
                    return Ok(fork_operation_failure(
                        &source,
                        receipt,
                        "fork_not_dispatched",
                        "fork turn was not found",
                    ));
                }
                if receipt_only {
                    return Ok(fork_operation_failure(
                        &source,
                        receipt,
                        "fork_receipt_missing",
                        "Fork has not been dispatched",
                    ));
                }
                None
            }
        };
        let saved_child_turn = pending_child
            .as_ref()
            .and_then(|(_, _, saved_turn)| saved_turn.clone());
        let Some(last_turn_id) =
            saved_child_turn.or_else(|| resolve_live_turn().map(str::to_owned))
        else {
            return Ok(fork_turn_not_found());
        };
        let associated = pending_child
            .as_ref()
            .is_some_and(|(thread_id, _, _)| self.fork_child_is_associated(thread_id));
        if receipt_only && !associated {
            // An unassociated child needs its saved model route restored.
            return Ok(fork_model_required(&source, receipt));
        }
        // Only outcomes that need native work initialize Codex. Committed
        // recovery must not wait for the native app server or model routes.
        let mut source_for_fork = source.clone();
        set_runtime_handle_model_selection(&mut source_for_fork.runtime_handle, &payload);
        let mut request = runtime_event_request_from_link(&source_for_fork);
        apply_runtime_payload_metadata(&mut request, &payload);
        if let Some(model_config) = payload
            .get("modelConfig")
            .or_else(|| payload.get("model_config"))
            .filter(|value| value.is_object())
            .cloned()
        {
            request.model_config = model_config;
        }
        store_runtime_execution_request(&mut source_for_fork.runtime_handle, &request);
        // Use the same named-home client for creation, recovery, and deletion.
        let codex_client = self
            .codex_app_server
            .for_request(&request)
            .map_err(|error| AppIpcError::new("fork_recovery_required", error))?;
        self.ensure_notification_router().await;
        let recovered = match pending_child {
            Some((thread_id, child_guard, _)) => {
                let recovery = codex_client
                    .recover_fork_thread(&source_thread_id, &thread_id, &request, associated)
                    .await;
                match recovery {
                    Ok(()) => Some((thread_id, child_guard)),
                    Err(error) if !associated && fork_thread_not_found(&error, &thread_id) => {
                        // Recovery may use the saved native turn. After waiting
                        // for native recovery, recheck the current source before
                        // authorizing a replacement fork.
                        let (current_source, current_thread) = self
                            .active_fork_source(
                                &payload,
                                Some(source_thread_id.clone()),
                                receipt.operation_id().is_some(),
                            )
                            .await?;
                        if current_thread != source_thread_id
                            || resolve_fork_live_turn(&current_source, &requested_turn_id)
                                .as_deref()
                                != Some(last_turn_id.as_str())
                        {
                            return Err(AppIpcError::new(
                                "fork_recovery_required",
                                "The original reply is no longer available for forking.",
                            ));
                        }
                        receipt.retire().await?;
                        None
                    }
                    Err(error) => {
                        return Err(AppIpcError::new(
                            "fork_recovery_required",
                            format!("Could not recover fork {thread_id}: {error}"),
                        ));
                    }
                }
            }
            None => None,
        };
        let (thread_id, child_guard, fork) = if let Some((thread_id, child_guard)) = recovered {
            (thread_id, child_guard, None)
        } else {
            let dispatch = ForkDispatchReceipt {
                receipt,
                turn_id: &last_turn_id,
            };
            let fork = match codex_client
                .fork_thread_at(&source_thread_id, None, &last_turn_id, &request, &dispatch)
                .await
            {
                Ok(fork) => fork,
                Err(error) => {
                    log_executor_event(
                        "runtime task fork failed",
                        &[
                            ("local_task_id", source.local_task_id.clone()),
                            ("source_thread_id", source_thread_id.clone()),
                            ("last_turn_id", last_turn_id.clone()),
                            ("error", error.clone()),
                        ],
                    );
                    if !receipt.dispatched()
                        || error == "fork turn was not found"
                        || fork_thread_not_found(&error, &source_thread_id)
                    {
                        receipt.retire().await?;
                        if receipt.dispatch_write_failed() {
                            return Err(AppIpcError::new("storage_error", error));
                        }
                        return Ok(fork_operation_failure(
                            &source,
                            receipt,
                            "fork_not_dispatched",
                            &error,
                        ));
                    }
                    return Ok(fork_recovery_response(
                        &source,
                        receipt,
                        receipt.recovery_token(),
                        "fork_recovery_required",
                        &format!("Native fork outcome is unknown: {error}"),
                    ));
                }
            };
            let thread_id = fork.id().to_owned();
            let child_guard = self.task_send_gate(&thread_id).lock_owned().await;
            // Persist the exact native child before attempting any task-index
            // mutation. If this write fails after replacement, a retry still
            // sees the child. Otherwise Creating prevents another native fork.
            if let Err(error) = receipt
                .write(&ForkReceiptState::Child {
                    thread_id: thread_id.clone(),
                    source_thread_id: Some(source_thread_id.clone()),
                    turn_id: Some(last_turn_id.clone()),
                })
                .await
            {
                let mut message = format!("Failed to record fork {thread_id}: {}", error.message);
                if !self.fork_child_is_associated(&thread_id) {
                    match fork.discard(&codex_client).await {
                        Err(cleanup_error)
                            if !fork_thread_not_found(&cleanup_error, &thread_id) =>
                        {
                            message.push_str(&format!(
                                "; native fork cleanup failed: {cleanup_error}"
                            ));
                            log_executor_event(
                                "fork receipt persistence and cleanup failed",
                                &[("thread_id", thread_id), ("error", cleanup_error)],
                            );
                        }
                        _ => {
                            self.remove_thread_event_route(&thread_id);
                            message.push_str("; native fork was deleted");
                            if let Err(error) = receipt.retire().await {
                                message.push_str(&format!("; {}", error.message));
                            }
                        }
                    }
                } else {
                    message.push_str(
                        "; preserved the child because its task link may already be associated",
                    );
                }
                return Err(AppIpcError::new("storage_error", message));
            }
            if !self.fork_child_is_associated(&thread_id) {
                fork.bind_route().map_err(|error| {
                    AppIpcError::new(
                        "fork_recovery_required",
                        format!("Could not restore the model route for fork {thread_id}: {error}"),
                    )
                })?;
            }
            (thread_id, child_guard, Some(fork))
        };
        if self.store.is_deleted_archived_task_id(&thread_id) {
            return Err(AppIpcError::new(
                "fork_recovery_required",
                format!("Pending fork {thread_id} was deleted and is still being cleaned up"),
            ));
        }
        let title = string_field(&payload, "title").unwrap_or_else(|| source.title.clone());
        let mut parent = json!({
            "taskId": source.local_task_id,
            "threadId": source_thread_id,
            "lastTurnId": last_turn_id,
        });
        if let Some(operation_id) = receipt.operation_id() {
            parent["forkOperationId"] = json!(operation_id);
        }
        let link = forked_task_link(
            &source_for_fork,
            thread_id.clone(),
            thread_id.clone(),
            title,
            parent,
        );
        let store = self.store.clone();
        let stored = tokio::task::spawn_blocking(move || store.try_insert_fork_task(link))
            .await
            .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?;
        let link = match stored {
            Ok(link) => link,
            Err(error) => {
                let mut message = format!("Failed to persist fork {thread_id}: {error}");
                if RuntimeWorkStore::fork_insert_may_have_committed(&error)
                    || self.fork_child_is_associated(&thread_id)
                {
                    message.push_str(
                        "; preserved the child because its task link may already be associated",
                    );
                } else if let Some(fork) = fork {
                    match fork.discard(&codex_client).await {
                        Err(cleanup_error)
                            if !fork_thread_not_found(&cleanup_error, &thread_id) =>
                        {
                            message.push_str(&format!(
                                "; native fork cleanup failed: {cleanup_error}"
                            ));
                        }
                        _ => {
                            self.remove_thread_event_route(&thread_id);
                            message.push_str("; native fork was deleted");
                            if let Err(error) = receipt.retire().await {
                                message.push_str(&format!("; {error:?}"));
                            }
                        }
                    }
                } else {
                    message.push_str("; preserved the child for the next retry");
                }
                log_executor_event(
                    "runtime task fork persistence failed",
                    &[("thread_id", thread_id), ("error", message.clone())],
                );
                return Err(AppIpcError::new("storage_error", message));
            }
        };
        drop(fork);
        let receipt_error = if receipt.operation_id().is_some()
            && !self.store.fork_index_requires_child_receipt()
        {
            receipt
                .write(&ForkReceiptState::Committed {
                    thread_id,
                    source_thread_id: Some(source_thread_id),
                    turn_id: Some(last_turn_id),
                })
                .await
                .err()
                .map(|error| {
                    // The child link is already durable, so report acceptance
                    // even if marking the receipt fails. The earlier Child
                    // receipt still prevents another native fork.
                    log_executor_event(
                        "accepted fork receipt commit failed",
                        &[("error", error.message.clone())],
                    );
                    error.message
                })
        } else {
            None
        };
        drop(child_guard);
        self.project_runtime_link_status(&link);
        self.completed_fork_response(&source, &link, receipt, receipt_error)
            .await
    }

    async fn durable_fork_child_link(
        &self,
        child_id: &str,
        source_thread_id: &str,
        turn_id: &str,
    ) -> Result<Option<RuntimeTaskLink>, AppIpcError> {
        let store = self.store.clone();
        let child_id = child_id.to_owned();
        let source_thread_id = source_thread_id.to_owned();
        let turn_id = turn_id.to_owned();
        tokio::task::spawn_blocking(move || {
            store.durable_fork_child(&child_id, &source_thread_id, &turn_id)
        })
        .await
        .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?
        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))
    }

    async fn replay_committed_fork(
        &self,
        source: &RuntimeTaskLink,
        thread_id: &str,
        source_thread_id: &str,
        last_turn_id: &str,
        receipt: &ForkReceipt,
    ) -> Result<Value, AppIpcError> {
        let _child_guard = self.task_send_gate(thread_id).lock_owned().await;
        if self.confirm_deleted_fork_child(thread_id, true).await? {
            return self
                .record_deleted_fork_response(source, thread_id, receipt)
                .await;
        }
        let store = self.store.clone();
        let child_id = thread_id.to_owned();
        let source_thread_id = source_thread_id.to_owned();
        let last_turn_id = last_turn_id.to_owned();
        let stored = tokio::task::spawn_blocking(move || {
            if store.is_deleted_archived_task_id(&child_id) {
                return None;
            }
            store.find_summary_by_thread_id(&child_id).filter(|link| {
                link.thread_id.as_deref() == Some(child_id.as_str())
                    && link.runtime.eq_ignore_ascii_case("codex")
                    && !store.is_deleted_archived_task_id(&link.local_task_id)
                    && fork_parent_matches(link, &source_thread_id, &last_turn_id)
            })
        })
        .await
        .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?;
        let link = stored.ok_or_else(|| {
            AppIpcError::new(
                "fork_recovery_required",
                format!("Committed fork {thread_id} is no longer available"),
            )
        })?;
        // The opened task loads its transcript through the normal path.
        Ok(self.fork_result(source, &link, receipt, None, None))
    }

    async fn replay_cleaned_fork(
        &self,
        source: &RuntimeTaskLink,
        thread_id: &str,
        receipt: &ForkReceipt,
    ) -> Result<Value, AppIpcError> {
        let _child_guard = self.task_send_gate(thread_id).lock_owned().await;
        if !self.confirm_deleted_fork_child(thread_id, false).await? {
            return Err(AppIpcError::new(
                "fork_recovery_required",
                format!("Pending fork {thread_id} is still being removed"),
            ));
        }
        self.record_deleted_fork_response(source, thread_id, receipt)
            .await
    }

    async fn confirm_deleted_fork_child(
        &self,
        thread_id: &str,
        require_tombstone: bool,
    ) -> Result<bool, AppIpcError> {
        let store = self.store.clone();
        let child_id = thread_id.to_owned();
        tokio::task::spawn_blocking(move || {
            if !require_tombstone {
                store.confirm_fork_child_absent(&child_id)
            } else if store.is_deleted_archived_task_id(&child_id) {
                store.confirm_deleted_fork_child(&child_id)
            } else {
                Ok(false)
            }
        })
        .await
        .map_err(|error| AppIpcError::new("fork_recovery_required", error.to_string()))?
        .map_err(|error| AppIpcError::new("storage_error", error.to_string()))
    }

    async fn record_deleted_fork_response(
        &self,
        source: &RuntimeTaskLink,
        thread_id: &str,
        receipt: &ForkReceipt,
    ) -> Result<Value, AppIpcError> {
        let response = fork_deleted_response(source, thread_id, receipt, &self.device_id)?;
        // Archived-task tombstones can expire. Persist the proven terminal
        // result until its delivery is acknowledged by the original caller.
        receipt
            .write(&ForkReceiptState::Deleted {
                thread_id: thread_id.to_owned(),
            })
            .await?;
        Ok(response)
    }

    async fn completed_fork_response(
        &self,
        source: &RuntimeTaskLink,
        link: &RuntimeTaskLink,
        receipt: &ForkReceipt,
        mut setup_error: Option<String>,
    ) -> Result<Value, AppIpcError> {
        let local_task_id = &link.local_task_id;
        let (transcript, setup_error) =
            match self.transcript(json!({ "taskId": local_task_id })).await {
                Ok(transcript) => (Some(transcript), setup_error),
                Err(error) => {
                    log_executor_event(
                        "runtime task fork transcript failed",
                        &[
                            ("target_task_id", local_task_id.to_owned()),
                            ("error", error.message.clone()),
                        ],
                    );
                    let message = match setup_error.take() {
                        Some(previous) => format!("{previous}; {}", error.message),
                        None => error.message,
                    };
                    (None, Some(message))
                }
            };
        Ok(self.fork_result(source, link, receipt, transcript, setup_error))
    }

    fn fork_result(
        &self,
        source: &RuntimeTaskLink,
        link: &RuntimeTaskLink,
        receipt: &ForkReceipt,
        transcript: Option<Value>,
        setup_error: Option<String>,
    ) -> Value {
        let local_task_id = &link.local_task_id;
        log_executor_event(
            "runtime task fork completed",
            &[
                ("local_task_id", source.local_task_id.clone()),
                ("target_task_id", local_task_id.to_owned()),
            ],
        );
        let mut response = json!({
            "success": true,
            "accepted": true,
            "source": {
                "deviceId": self.device_id,
                "taskId": source.local_task_id,
                "workspacePath": source.workspace_path,
            },
            "target": {
                "deviceId": self.device_id,
                "taskId": local_task_id,
                "workspacePath": link.workspace_path,
            },
            "runtime": "codex",
            "transcript": transcript,
            "setupError": setup_error,
        });
        if let Some(operation_id) = receipt.operation_id() {
            response["forkOperationId"] = json!(operation_id);
            response["target"]["threadId"] = json!(link.thread_id);
        }
        response
    }

    fn fork_child_is_associated(&self, thread_id: &str) -> bool {
        self.store.get_task_summary(thread_id).is_some()
            || self.local_task_by_thread_id(thread_id).is_some()
    }

    pub(super) async fn create_scoped_personal_task(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let scope = super::transcript_sync::require_sync_account_scope(&payload)?;
        let mut create = payload["createParams"].clone();
        validate_sync_personal_create(&create)?;
        normalize_user_message_presentation(&mut create)?;
        let task_id = id_field(&create, "taskId")
            .or_else(|| id_field(&create, "task_id"))
            .ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "A stable task ID is required for scoped creation",
                )
            })?;
        let gate = self.task_send_gate(&task_id);
        let _guard = gate.lock().await;
        super::dispatch::boxed_rpc(|| {
            self.create_task_after_local_checks(
                create,
                TaskStartInput::Other,
                None,
                None,
                Some(scope),
            )
        })
        .await
    }

    pub(super) async fn create_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.create_task_with_initial_permissions(payload, TaskStartInput::Other, None, None)
            .await
    }

    pub(super) async fn create_personal_control_task(
        &self,
        payload: Value,
        scope: Option<ControlAccountScope>,
    ) -> Result<Value, AppIpcError> {
        self.create_task_with_initial_permissions(
            payload,
            scope.map_or(TaskStartInput::Other, TaskStartInput::PersonalControl),
            None,
            None,
        )
        .await
    }

    pub(super) async fn create_task_with_initial_permissions(
        &self,
        mut payload: Value,
        input: TaskStartInput,
        initial_permissions: Option<InitialStandInPermissions>,
        owner_request: Option<&RuntimeTaskLink>,
    ) -> Result<Value, AppIpcError> {
        if !matches!(input, TaskStartInput::Activity) && payload.get("commandId").is_none() {
            self.store.refresh_index_from_disk_if_changed();
        }
        self.bind_stand_in_owner_command(&mut payload, matches!(input, TaskStartInput::Activity));
        normalize_user_message_presentation(&mut payload)?;
        if payload.get("initialMessageSequence").is_some() {
            if let Some(task) = runtime_task_id(&payload) {
                payload["taskId"] = json!(task);
            }
        }
        let command_gate = (payload.get("commandId").is_some()
            || payload.get("initialMessageSequence").is_some())
        .then(|| runtime_task_id(&payload))
        .flatten()
        .map(|id| self.task_send_gate(&id));
        let _command_guard = match command_gate.as_ref() {
            Some(gate) => Some(gate.lock().await),
            None => None,
        };
        super::dispatch::boxed_rpc(|| {
            self.create_task_after_local_checks(
                payload,
                input,
                initial_permissions,
                owner_request,
                None,
            )
        })
        .await
    }

    async fn create_task_after_local_checks(
        &self,
        mut payload: Value,
        input: TaskStartInput,
        initial_permissions: Option<InitialStandInPermissions>,
        owner_request: Option<&RuntimeTaskLink>,
        sync_account_scope: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let schema_version = payload
            .get("schemaVersion")
            .or_else(|| payload.get("schema_version"))
            .map(|value| {
                value.as_u64().ok_or_else(|| {
                    AppIpcError::new(
                        "bad_request",
                        "runtime task create schemaVersion must be an integer",
                    )
                })
            })
            .transpose()?
            .unwrap_or(1);
        if !matches!(schema_version, 1 | 2) {
            return Err(AppIpcError::new(
                "unsupported_schema_version",
                format!("runtime task create schemaVersion {schema_version} is unsupported"),
            ));
        }
        if let Some(task_id) =
            id_field(&payload, "taskId").or_else(|| id_field(&payload, "task_id"))
        {
            let enrolled = self.store.sync_enrollment(&task_id).map_err(|_| {
                AppIpcError::new(
                    "transcript_read_failed",
                    "Could not read the synchronization enrollment",
                )
            })?;
            if enrolled
                .as_deref()
                .is_some_and(|scope| Some(scope) != sync_account_scope)
            {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "A scoped task cannot be recreated from another account",
                ));
            }
        }
        let initial_sequence = self.prepare_initial_message_sequence(&mut payload)?;
        if let Some(receipt) = self.existing_payload_command(&payload, false).await? {
            if let Some(batch) = initial_sequence {
                let _ = self
                    .persist_initial_message_sequence(
                        &runtime_task_id(&payload).expect("message sequence requires a task ID"),
                        batch,
                    )
                    .await?;
            }
            return Ok(receipt);
        }
        if schema_version == 2 {
            crate::runtime_work::task_create_contract::validate_runtime_task_create_v2(&payload)
                .map_err(|error| AppIpcError::new("invalid_request", error))?;
        }
        let runtime = string_field(&payload, "runtime").unwrap_or_else(|| "codex".to_owned());
        let runtime = match runtime.as_str() {
            "acp" => "acp".to_owned(),
            name if is_codex_runtime(name) => "codex".to_owned(),
            name if is_claude_runtime(name) => "claude_code".to_owned(),
            _ => {
                return Err(AppIpcError::new(
                    "unsupported_runtime",
                    format!("unsupported runtime: {runtime}"),
                ));
            }
        };
        let provider_instance = self.resolve_new_task_provider(&runtime, &payload)?;
        let force_start = bool_field(&payload, "forceStart")
            .or_else(|| bool_field(&payload, "force_start"))
            .unwrap_or(false);
        let local_task_id = id_field(&payload, "taskId")
            .or_else(|| id_field(&payload, "task_id"))
            .unwrap_or_else(|| format!("{runtime}-local-{}", now_ms()));
        let failed_start = self
            .store
            .read_task(&local_task_id, |link| {
                (link.status == "failed" && runtime_session_id_from_link(link).is_none())
                    .then(|| link.clone())
            })
            .flatten();
        let mut payload_workspace_path = workspace_path(&payload).or_else(|| {
            failed_start
                .as_ref()
                .map(|link| link.workspace_path.clone())
        });
        let title = string_field(&payload, "title")
            .or_else(|| failed_start.as_ref().map(|link| link.title.clone()))
            .or_else(|| string_field(&payload, "message"))
            .unwrap_or_else(|| local_task_id.clone());
        let mut request = execution_request(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        apply_runtime_payload_metadata(&mut request, &payload);
        if is_codex_runtime(&runtime)
            && !request.ephemeral
            && request
                .extra
                .get("origin")
                .is_some_and(super::super::conversation_sessions::is_identity_origin)
            && self.assistant_history_over_capacity()
        {
            return Err(super::segment_retention::assistant_history_capacity_error());
        }
        if payload["origin"]["dispatchRole"] == "member" {
            request.system_prompt =
                crate::task_runtime::collaboration_member_system_prompt(&request.system_prompt);
        }
        let deferred_environment = project_preparation::configure(&mut request, &payload)?;
        if deferred_environment {
            payload_workspace_path = None;
        }

        if is_claude_runtime(&runtime) {
            ensure_claude_execution_identity(&local_task_id, &mut request);
        }
        set_runtime_task_title(&mut request, &title);
        self.stamp_stand_in_owner_request(
            &local_task_id,
            &mut request,
            matches!(input, TaskStartInput::Activity),
            matches!(input, TaskStartInput::Owner),
        )?;
        self.resolve_local_model_reference(&mut request, &local_task_id)?;
        log_executor_event(
            "runtime task create identity",
            &[
                ("task_id", local_task_id.clone()),
                ("schema_version", schema_version.to_string()),
                ("device_id", self.device_id.clone()),
                (
                    "selected_model",
                    string_field(&payload, "modelId")
                        .or_else(|| string_field(&payload, "model_id"))
                        .unwrap_or_default(),
                ),
                (
                    "selected_model_type",
                    string_field(&payload, "modelType")
                        .or_else(|| string_field(&payload, "model_type"))
                        .unwrap_or_default(),
                ),
                (
                    "upstream_model",
                    string_field(&request.model_config, "model_id")
                        .or_else(|| string_field(&request.model_config, "model"))
                        .unwrap_or_default(),
                ),
                (
                    "upstream_protocol",
                    string_field(&request.model_config, "protocol")
                        .or_else(|| string_field(&request.model_config, "api_format"))
                        .unwrap_or_default(),
                ),
            ],
        );
        if is_codex_runtime(&runtime) {
            if let (Some(project_key), Some(project_name)) = (
                request.runtime_project_key.as_deref(),
                request.runtime_project_name.as_deref(),
            ) {
                if !request.runtime_workspace_roots.is_empty() {
                    upsert_codex_global_local_project(
                        project_key,
                        project_name,
                        &request.runtime_workspace_roots,
                        None,
                        None,
                    )
                    .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
                }
            }
        }
        let payload_has_workspace_path = payload_workspace_path.is_some();
        let workspace_source_task = payload
            .get("workspaceSourceTask")
            .or_else(|| payload.get("workspace_source_task"))
            .and_then(Value::as_object);
        let mut side_source = side_source_thread(&payload)?;
        let side_source_workspace_path = side_source
            .as_ref()
            .map(|source| source.workspace_path.clone());
        if let Some(source_workspace_path) = side_source_workspace_path.as_deref() {
            for requested_workspace_path in [payload_workspace_path.as_deref(), request.cwd()]
                .into_iter()
                .flatten()
            {
                if normalize_workspace_path(requested_workspace_path)
                    != normalize_workspace_path(source_workspace_path)
                {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "sideSource workspacePath conflicts with the requested workspace",
                    ));
                }
            }
        }
        let inherited_workspace_path = if let Some(source) = workspace_source_task {
            let source_device_id = source
                .get("deviceId")
                .or_else(|| source.get("device_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "workspace source device is required")
                })?;
            let source_task_id = source
                .get("taskId")
                .or_else(|| source.get("task_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "workspace source task is required")
                })?;
            if source_device_id != self.device_id {
                return Err(AppIpcError::new(
                    "workspace_source_unavailable",
                    "inherited workflow workspace belongs to another device",
                ));
            }
            Some(
                self.local_task_link(source_task_id)
                    .ok_or_else(|| {
                        AppIpcError::new(
                            "workspace_source_unavailable",
                            "inherited workflow workspace is unavailable",
                        )
                    })?
                    .workspace_path,
            )
        } else {
            None
        };
        let source_workspace_path = side_source_workspace_path
            .or(payload_workspace_path)
            .or(inherited_workspace_path)
            .or_else(|| request.cwd().map(str::to_owned))
            .or_else(|| {
                request
                    .runtime_project_key
                    .as_deref()
                    .and_then(|project_key| {
                        CodexGlobalProjectIndex::load()
                            .project_for_key(project_key)
                            .map(|project| project.workspace_path.clone())
                    })
            })
            .or_else(|| {
                (schema_version == 1).then(|| {
                    id_field(&payload, "local_project_id")
                        .and_then(|value| value.parse::<u64>().ok())
                        .and_then(|project_id| {
                            CodexGlobalProjectIndex::load()
                                .project_for_ui_id(&self.device_id, project_id)
                                .map(|project| project.workspace_path.clone())
                        })
                })?
            })
            .or_else(|| standalone_chat_workspace_path(&local_task_id, &request))
            .ok_or_else(|| {
                log_executor_event(
                    "runtime task create missing workspace path",
                    &[
                        ("task_id", local_task_id.clone()),
                        (
                            "payload_has_workspace_path",
                            payload_has_workspace_path.to_string(),
                        ),
                        ("request_cwd", request.cwd().unwrap_or_default().to_owned()),
                        (
                            "standalone_chat_workspace",
                            is_standalone_chat_workspace(&request).to_string(),
                        ),
                        (
                            "request_extra_keys",
                            format!("{:?}", request.extra.keys().collect::<Vec<_>>()),
                        ),
                    ],
                );
                AppIpcError::new("bad_request", "workspacePath is required")
            })?;
        if request.project_workspace_path.as_deref() != Some(source_workspace_path.as_str()) {
            request.project_workspace_path = Some(source_workspace_path.clone());
        }
        // Only auto-attach sibling project roots for non-worktree tasks; git_worktree
        // tasks create worktrees only for the primary root unless multiple roots are
        // explicitly selected.
        if request.workspace_source.as_deref() != Some("git_worktree") {
            self.apply_project_workspace_roots(&mut request);
        }
        // Never inherit caller-supplied or stale internal deferred worktree keys into a new task.
        for key in super::multi_worktree::DEFERRED_WORKTREE_EXTRA_KEYS {
            request.extra.remove(*key);
        }
        let mut planned_managed_worktree_paths = Vec::new();
        let workspace_path = if !deferred_environment
            && side_source.is_none()
            && request.workspace_source.as_deref() == Some("git_worktree")
        {
            let git_ref = payload
                .get("execution")
                .and_then(|execution| execution.get("workspace"))
                .and_then(|workspace| workspace.get("branch"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|branch| !branch.is_empty())
                .map(ToOwned::to_owned);
            let repo_branches = super::multi_worktree::extract_repository_branches(&payload);
            let origin = request.extra.get("origin");
            let require_all_git = origin
                .and_then(|origin| origin.get("initiatedBy"))
                .and_then(Value::as_str)
                == Some("stand_in")
                || matches!(
                    origin
                        .and_then(|origin| origin.get("type"))
                        .and_then(Value::as_str),
                    Some("stand_in_identity" | "issue_dispatch" | "stand_in_task")
                );
            let worktrees = self.worktrees.clone();
            let plan_source_path = source_workspace_path.clone();
            let plan_worktree_id = local_task_id.clone();
            let selected_roots: Vec<String> =
                repo_branches.iter().map(|(path, _)| path.clone()).collect();
            let context_roots = if require_all_git {
                Vec::new()
            } else {
                request.runtime_workspace_roots.clone()
            };
            let (planned, deferred_extra) = tokio::task::spawn_blocking(move || {
                super::multi_worktree::plan_task_worktrees_with_context_blocking(
                    &worktrees,
                    &plan_worktree_id,
                    &plan_source_path,
                    git_ref.as_deref(),
                    &selected_roots,
                    &context_roots,
                    &repo_branches,
                    require_all_git,
                )
            })
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_prepare_failed",
                    format!("Worktree planning task failed: {error}"),
                )
            })??;
            request.extra.extend(deferred_extra);
            planned_managed_worktree_paths = planned.managed_worktree_paths;
            planned.primary_scoped_path
        } else {
            source_workspace_path
        };
        log_executor_event(
            "runtime task workspace resolved",
            &[
                ("task_id", local_task_id.clone()),
                (
                    "requested_source",
                    payload
                        .pointer("/execution/workspace/source")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                ),
                (
                    "execution_source",
                    request.workspace_source.clone().unwrap_or_default(),
                ),
                ("side_source", side_source.is_some().to_string()),
                ("source_path", request.cwd().unwrap_or_default().to_owned()),
                ("workspace_path", workspace_path.clone()),
            ],
        );
        if request.project_workspace_path.as_deref() != Some(workspace_path.as_str()) {
            request.project_workspace_path = Some(workspace_path.clone());
        }

        let initial_user_message =
            prepare_initial_user_message(&local_task_id, &mut request, &mut payload);

        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            local_task_id.clone(),
            workspace_path.clone(),
            title.clone(),
            runtime.clone(),
        );
        if let Some((instance_id, revision)) = provider_instance {
            if let Some(model_id) = request.model_config["model_id"].as_str() {
                super::providers::snapshot_provider_model_labels(
                    &mut payload,
                    &instance_id,
                    model_id,
                );
            }
            link.runtime_handle["providerInstanceId"] = json!(instance_id);
            link.runtime_handle["providerRevision"] = json!(revision);
        }
        link.ephemeral = request.ephemeral || bool_field(&payload, "ephemeral").unwrap_or(false);
        if is_codex_runtime(&runtime) && link.ephemeral {
            // Visibility belongs to the task; native history must survive process reloads.
            request.ephemeral = true;
            request.persist_runtime_thread();
        }
        link.runtime_project_key = request.runtime_project_key.clone();
        link.runtime_workspace_roots = request.runtime_workspace_roots.clone();
        link.managed_worktree_paths = planned_managed_worktree_paths;
        link.project_instructions = request.system_prompt.clone();
        link.project_plugin_ids = project_plugin_ids(&request);
        set_runtime_handle_model_selection(&mut link.runtime_handle, &payload);
        if let Some(previous) = failed_start.as_ref() {
            for key in [
                "personalRuntimeControl",
                "personalRuntimeControlScope",
                "standInTaskPermissionsAccount",
            ] {
                if let Some(value) = previous.runtime_handle.get(key) {
                    link.runtime_handle[key] = value.clone();
                }
            }
        } else if let TaskStartInput::PersonalControl(scope) = &input {
            if !crate::workbench_control::restricted_request(&request)
                && request
                    .extra
                    .get("user_id")
                    .is_none_or(|user| user.as_i64() == Some(scope.user))
            {
                request.extra.insert("user_id".into(), json!(scope.user));
                link.runtime_handle["personalRuntimeControl"] = json!(true);
                link.runtime_handle["personalRuntimeControlScope"] =
                    StandInPermissionSource::ControlSavedTask(scope.clone())
                        .queued_value()
                        .expect("control account scope is serializable");
            }
        }
        store_runtime_execution_request(&mut link.runtime_handle, &request);
        apply_runtime_profile_handle(&mut link.runtime_handle, &payload);
        use super::super::stand_in_task_permissions::{
            save_task_permissions, task_permission_revision, task_permissions,
        };
        let previous_grant = failed_start.as_ref().filter(|previous| {
            super::super::util::runtime_origin(&previous.runtime_handle).is_some_and(|saved| {
                request.extra.get("origin").is_some_and(|current| {
                    [
                        "userId",
                        "deviceId",
                        "sourceTaskId",
                        "standInId",
                        "roleDelegation",
                    ]
                    .iter()
                    .all(|key| saved[*key] == current[*key])
                })
            })
        });
        let retained_permissions = previous_grant.and_then(|previous| {
            Some((
                task_permissions(previous)?,
                task_permission_revision(previous)?,
            ))
        });
        let permission_account = if retained_permissions.is_some() {
            previous_grant.and_then(|previous| {
                previous
                    .runtime_handle
                    .get("standInTaskPermissionsAccount")
                    .cloned()
            })
        } else {
            initial_permissions
                .as_ref()
                .and_then(|grant| grant.account.clone())
                .and_then(|account| {
                    StandInPermissionSource::ControlSavedTask(account).queued_value()
                })
        };
        if let Some(account) = permission_account {
            link.runtime_handle["standInTaskPermissionsAccount"] = account;
        }
        let permissions = retained_permissions.or_else(|| {
            initial_permissions
                .as_ref()
                .map(|grant| (grant.permissions, uuid::Uuid::new_v4()))
        });
        if let Some((permissions, revision)) = permissions {
            save_task_permissions(&mut link, permissions, revision);
        }
        if let Some(executable_path) = request
            .extra
            .get("runtime_executable_path")
            .or_else(|| request.extra.get("runtimeExecutablePath"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
        {
            if let Some(runtime_handle) = link.runtime_handle.as_object_mut() {
                runtime_handle.insert(
                    "runtimeExecutablePath".to_owned(),
                    Value::String(executable_path),
                );
            }
        }
        if let Some(permission_mode) = request
            .extra
            .get("claude_permission_mode")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
        {
            if let Some(runtime_handle) = link.runtime_handle.as_object_mut() {
                runtime_handle.insert(
                    "claudePermissionMode".to_owned(),
                    Value::String(permission_mode),
                );
            }
        }
        if let (Some(runtime_handle), Some(project_id)) = (
            link.runtime_handle.as_object_mut(),
            cloud_project_id(&request),
        ) {
            runtime_handle.insert("cloudProjectId".to_owned(), project_id);
        }
        if let (Some(runtime_handle), Some(origin)) = (
            link.runtime_handle.as_object_mut(),
            request
                .extra
                .get("origin")
                .filter(|value| value.is_object()),
        ) {
            runtime_handle.insert("origin".to_owned(), origin.clone());
        }
        if super::super::conversation_sessions::is_identity_conversation(&link)
            && link.runtime_handle["origin"]["type"] == "issue_dispatch"
            && side_source.is_none()
        {
            if let Some(id) = request
                .extra
                .get("runtime_command_id")
                .and_then(Value::as_str)
            {
                link.runtime_handle[PENDING_ISSUE_START] = json!(id);
            }
        }
        super::providers::save_model_binding(
            &mut link,
            &payload,
            initial_permissions.as_ref().map(|grant| grant.permissions),
            previous_grant,
        )?;
        let scoped_codex = sync_account_scope.is_some() && runtime == "codex";
        if scoped_codex {
            link.runtime_handle["portableInitialCodexTurn"] = json!({
                "requestTurnId": request.subtask_id,
            });
        }
        if let Some(mut message) = initial_user_message {
            if scoped_codex || matches!(runtime.as_str(), "acp" | "claude_code") {
                message["turnId"] = json!(request.subtask_id);
            }
            set_runtime_handle_messages(&mut link.runtime_handle, vec![message]);
        }
        if let Some(presentation) = user_message_presentation(&payload) {
            append_runtime_handle_user_message_presentation(&mut link.runtime_handle, presentation);
        }
        if let Some(previous) = failed_start.as_ref() {
            link.execution_backend = previous.execution_backend.clone();
        }
        self.preserve_failed_start_context(&mut link);
        let has_saved_permissions = permissions.is_some()
            && super::stand_in_task_permissions::task_permissions(&link).is_some();
        if let Some(supervisor) = payload
            .get("initialSupervisor")
            .or_else(|| payload.get("initial_supervisor"))
        {
            let configured = super::supervisor::configured_supervisor(supervisor, None)?;
            self.configure_supervisor_model(&local_task_id, &configured, supervisor)?;
            link.supervisor = Some(configured);
        }
        let initial_sequence_attempt = initial_sequence.as_ref().map(|batch| batch.id.clone());
        let initial_sequence_revision = if let Some(batch) = initial_sequence {
            self.persist_initial_message_sequence(&local_task_id, batch)
                .await?
        } else {
            None
        };
        let mut runtime_handle = runtime_handle_json(&link);
        let ordinary_admission = {
            // Owner admissions publish under the queue lock and cancellation
            // uses the lifecycle lock, including the preparation fast path.
            let _queue = if owner_request.is_some() {
                Some(self.turn_queue_operation.lock().await)
            } else {
                None
            };
            let _lifecycle = owner_request.map(|_| {
                self.stand_in_lifecycle_gate
                    .lock()
                    .expect("stand-in lifecycle gate poisoned")
            });
            if owner_request.is_some_and(|actor| !self.has_current_stand_in_owner_request(actor)) {
                return Err(super::stand_in_role_delegation::denied());
            }
            if let Some(scope) = sync_account_scope {
                self.store
                    .try_create_scoped_task(link.clone(), scope, &request.subtask_id)
                    .map_err(|error| {
                        AppIpcError::new(
                            "runtime_task_save_failed",
                            format!("Could not create scoped task: {error}"),
                        )
                    })?;
                self.retain_runtime_model_config(&local_task_id, &request.model_config);
                self.project_runtime_link_status(&link);
                Ok(())
            } else if link.runtime_handle["origin"]["type"] == "stand_in_task"
                && link.runtime_handle["origin"]["roleDelegation"].is_object()
            {
                let source = initial_permissions
                    .as_ref()
                    .and_then(|grant| grant.source.as_deref());
                let issue_identity = source
                    .and_then(|source| self.owned_issue_origin(source))
                    .map(super::stand_in_task_permissions::issue_conversation_identity);
                let link = self.store.try_upsert_task_if_source_matches(
                    link,
                    source.map(|source| source.local_task_id.as_str()),
                    issue_identity.as_deref(),
                    |current| source.is_none_or(|source| current.is_some_and(|current| {
                        !matches!(current.status.as_str(), "archived" | "cancelled")
                            && current.runtime_handle["origin"] == source.runtime_handle["origin"]
                            && super::stand_in_task_permissions::inherited_task_permission_inputs_match(source, current)
                    })),
                ).map_err(|error| {
                    log_executor_event(
                        "Specialist task persistence failed",
                        &[
                            ("task_id", local_task_id.clone()),
                            ("error", error.to_string()),
                        ],
                    );
                    AppIpcError::new("runtime_task_save_failed", "Could not save delegated task")
                })?.ok_or_else(super::stand_in_role_dependencies::role_settings_changed)?;
                self.retain_runtime_model_config(&local_task_id, &request.model_config);
                self.project_runtime_link_status(&link);
                Ok(())
            } else {
                self.store.try_admit_task(link).map(|link| {
                    self.retain_runtime_model_config(&local_task_id, &request.model_config);
                    self.project_runtime_link_status(&link);
                })
            }
        };
        if let Err(error) = ordinary_admission {
            if let Some((attempt, revision)) = initial_sequence_attempt
                .as_deref()
                .zip(initial_sequence_revision)
                .filter(|_| !crate::runtime_work::store::index_commit_is_uncertain(&error))
            {
                if let Err(rollback) = self
                    .rollback_initial_message_sequence(&local_task_id, attempt, revision)
                    .await
                {
                    log_executor_event(
                        "initial message sequence rollback failed",
                        &[("task_id", local_task_id.clone()), ("code", rollback.code)],
                    );
                }
            }
            return Err(AppIpcError::new(
                "runtime_task_save_failed",
                format!("Could not save runtime task: {error}"),
            ));
        }
        self.schedule_worktree_prune();
        let claude = is_claude_runtime(&runtime);
        let mut turn = SpawnTurnRequest::new(local_task_id.clone(), runtime.clone(), request);
        if claude {
            self.prepare_claude_goal(&local_task_id, &mut turn.request, &payload);
        } else if is_codex_runtime(&runtime) {
            turn.initial_thread_goal = initial_thread_goal_from_payload(&payload);
            if let Some(mut source) = side_source.take() {
                self.prepare_side_source(&mut source).await?;
                turn.fork_thread_id = Some(source.thread_id);
                turn.fork_thread_path = source.thread_path;
            }
        }
        let admission = if force_start {
            TurnAdmission::Forced
        } else {
            TurnAdmission::Normal
        };
        let permission_source = StandInPermissionAdmission::NewTask {
            input,
            has_grant: has_saved_permissions,
        }
        .permission_source(&turn);
        if let Err(error) = self.schedule_turn(turn, admission, permission_source).await {
            self.retain_failed_runtime_task(&local_task_id, &error);
            if let Some(attempt) = initial_sequence_attempt {
                if let Err(settlement) = self
                    .settle_sequence_admission_error(&local_task_id, attempt)
                    .await
                {
                    log_executor_event(
                        "initial message sequence failed admission settlement",
                        &[
                            ("task_id", local_task_id.clone()),
                            ("code", settlement.code),
                        ],
                    );
                }
            }
            if !claude {
                self.forget_runtime_model_config(&local_task_id);
                self.supervisor_model_configs
                    .lock()
                    .expect("supervisor model config map lock should not be poisoned")
                    .remove(&local_task_id);
            }
            return Err(error);
        }
        let queue_position = self
            .queued_local_task_position(&local_task_id)
            .map(|position| position + 1);
        if let (Some(queue_position), Some(runtime_handle)) =
            (queue_position, runtime_handle.as_object_mut())
        {
            runtime_handle.insert("queuePosition".to_owned(), json!(queue_position));
        }
        let _ = self.track_default_work_item_async(
            local_task_id.clone(),
            title.clone(),
            string_field(&payload, "message").unwrap_or_default(),
        );
        match payload.get("friendlyTitleExecutionRequest").cloned() {
            Some(value) => match serde_json::from_value::<ExecutionRequest>(value) {
                Ok(execution_request) => {
                    log_executor_event(
                        "friendly task title generation queued",
                        &[("local_task_id", local_task_id.clone())],
                    );
                    let handler = self.clone();
                    let friendly_payload = json!({
                        "taskId": local_task_id,
                        "sourceTitle": title,
                        "executionRequest": execution_request,
                    });
                    tokio::spawn(async move {
                        if let Err(error) = handler.generate_friendly_title(friendly_payload).await
                        {
                            log_executor_event(
                                "friendly task title generation failed",
                                &[("error", error.message)],
                            );
                        }
                    });
                }
                Err(error) => log_executor_event(
                    "friendly task title generation rejected",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("reason", "invalid_execution_request".to_owned()),
                        ("error", error.to_string()),
                    ],
                ),
            },
            None => log_executor_event(
                "friendly task title generation skipped",
                &[
                    ("local_task_id", local_task_id.clone()),
                    ("reason", "missing_execution_request".to_owned()),
                ],
            ),
        }

        Ok(json!({
            "success": true,
            "accepted": true,
            "deviceId": self.device_id,
            "taskId": local_task_id,
            "workspacePath": if deferred_environment { "" } else { &workspace_path },
            "workspacePending": deferred_environment,
            "runtime": runtime,
            "runtimeHandle": runtime_handle,
            "status": if queue_position.is_some() { "queued" } else { "running" },
            "queuePosition": queue_position,
        }))
    }

    pub(super) fn retain_failed_runtime_task(&self, local_task_id: &str, error: &AppIpcError) {
        self.store.update_task(local_task_id, |link| {
            apply_local_task_failure(link, error);
        });
        self.record_stand_in_completion_outbox(local_task_id, "failed");
    }

    pub(super) fn record_runtime_turn_id(
        &self,
        local_task_id: &str,
        subtask_id: &str,
        turn_id: &str,
        client_user_message_id: Option<&str>,
    ) {
        self.store.update_task(local_task_id, |link| {
            if !link.runtime_handle.is_object() {
                link.runtime_handle = json!({});
            }
            if let Some(runtime_handle) = link.runtime_handle.as_object_mut() {
                runtime_handle.insert("lastTurnId".to_owned(), Value::String(turn_id.to_owned()));
                if subtask_id == turn_id {
                    runtime_handle.remove("lastRequestTurnId");
                } else {
                    runtime_handle.insert("lastRequestTurnId".to_owned(), json!(subtask_id));
                }
                if let Some(initial) = runtime_handle.get_mut("portableInitialCodexTurn") {
                    if initial["requestTurnId"] == subtask_id && initial["nativeTurnId"].is_null() {
                        initial["nativeTurnId"] = json!(turn_id);
                    }
                }
                if let Some(input) = runtime_handle.get_mut("portableCodexContinuation") {
                    if input["requestTurnId"] == subtask_id && input["nativeTurnId"].is_null() {
                        input["nativeTurnId"] = json!(turn_id);
                    }
                }
                let mappings = runtime_handle
                    .entry("turnIdsBySubtask")
                    .or_insert_with(|| json!({}));
                if let Some(mappings) = mappings.as_object_mut() {
                    mappings.insert(subtask_id.to_owned(), Value::String(turn_id.to_owned()));
                }
            }
            if let Some(client_user_message_id) = client_user_message_id {
                bind_runtime_handle_user_message_presentation_to_turn(
                    &mut link.runtime_handle,
                    client_user_message_id,
                    turn_id,
                    link.thread_id.as_deref(),
                );
            }
        });
    }

    pub(super) fn record_superseded_runtime_transcript_turn(
        &self,
        local_task_id: &str,
        turn_id: &str,
    ) {
        self.store.update_task(local_task_id, |link| {
            let identities = superseded_turn_identities(link, turn_id);
            let Some(runtime_handle) = link.runtime_handle.as_object_mut() else {
                link.runtime_handle = json!({
                    "supersededTranscriptTurnIds": identities,
                });
                return;
            };
            let turn_ids = runtime_handle
                .entry("supersededTranscriptTurnIds")
                .or_insert_with(|| json!([]));
            let Some(turn_ids) = turn_ids.as_array_mut() else {
                *turn_ids = json!(identities);
                return;
            };
            for identity in identities {
                if !turn_ids
                    .iter()
                    .any(|existing| existing.as_str() == Some(&identity))
                {
                    turn_ids.push(Value::String(identity));
                }
            }
        });
    }

    pub(super) fn record_overload_recovery_turn(&self, local_task_id: &str, turn_id: &str) {
        self.store.update_task(local_task_id, |link| {
            let turns = link
                .runtime_handle
                .as_object_mut()
                .expect("Codex task runtime handle must be an object")
                .entry("overloadRecoveryTurnIds")
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .expect("overload recovery turn IDs must be an array");
            if !turns.iter().any(|value| value.as_str() == Some(turn_id)) {
                turns.push(json!(turn_id));
            }
        });
    }

    pub(super) async fn send_message(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.send_message_from_owner(payload, false).await
    }

    pub(super) async fn send_message_from_event(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.send_message_with_task_gate(
            payload,
            MessageSendContext {
                from_event: true,
                ..Default::default()
            },
            None,
            false,
        )
        .await
    }

    pub(super) async fn send_control_continuation(
        &self,
        payload: Value,
        scope: ControlAccountScope,
    ) -> Result<Value, AppIpcError> {
        self.send_message_with_task_gate(
            payload,
            MessageSendContext {
                owner_message: Some(OwnerMessage::AuthenticatedControl(scope)),
                ..Default::default()
            },
            None,
            false,
        )
        .await
    }

    pub(super) async fn send_stand_in_role_result(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let task = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let gate = self.task_send_gate(&task);
        let _guard = gate.lock().await;
        let user = payload["userId"].as_i64().ok_or_else(|| {
            AppIpcError::new("permission_denied", "Assistant result has no owner")
        })?;
        if !self.local_task_link(&task).is_some_and(|link| {
            super::stand_in_role_delegation::owned_role_task(&link, user, &self.device_id)
                && !matches!(link.status.as_str(), "archived" | "cancelled")
        }) {
            return Ok(json!({"success": false, "accepted": false, "code": "owner_unavailable"}));
        }
        self.send_stand_in_result_under_gate(&task, user, payload)
            .await
    }

    pub(super) async fn send_stand_in_subagent_result(
        &self,
        task: &str,
        completion: &super::stand_in_subagents::NativeSubagentCompletion,
        evidence: &str,
    ) -> Result<(), AppIpcError> {
        let gate = self.task_send_gate(task);
        let _guard = gate.lock().await;
        let Some(link) = self.local_task_link(task) else {
            return Ok(());
        };
        let Some(user) = completion.eligible_owner(&link, &self.device_id) else {
            return Ok(());
        };
        if self
            .parent_role_result_receipt(task, user, &completion.command_id())
            .await?
            .is_some()
        {
            return Ok(());
        }
        let Some(payload) = self
            .local_task_link(task)
            .and_then(|link| completion.activity(&link, &self.device_id, evidence))
        else {
            return Ok(());
        };
        let result = Box::pin(self.send_message_with_activity_checks(
            payload,
            MessageSendContext {
                activity: true,
                from_event: true,
                ..Default::default()
            },
        ))
        .await?;
        if !super::stand_in_role_results::role_result_was_accepted(&result) {
            return Err(AppIpcError::new(
                result["code"].as_str().unwrap_or("not_accepted"),
                "The native subagent result continuation was not accepted",
            ));
        }
        Ok(())
    }

    async fn send_stand_in_result_under_gate(
        &self,
        task: &str,
        user: i64,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let command = super::stand_in_tasks::required(&payload, "commandId")?;
        // The result ID identifies a single child completion across parent profile changes.
        if let Some(receipt) = self.parent_role_result_receipt(task, user, command).await? {
            return Ok(receipt);
        }
        self.send_message_with_activity_checks(
            payload,
            MessageSendContext {
                activity: true,
                from_event: true,
                ..Default::default()
            },
        )
        .await
    }

    pub(super) async fn send_stand_in_role_retry(
        &self,
        intent: &Value,
        mut payload: Value,
        attempt: u64,
    ) -> Result<Value, AppIpcError> {
        let task = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let gate = self.task_send_gate(&task);
        let guard = gate.lock_owned().await;
        let context = MessageSendContext {
            stand_in_admission: Some(StandInSendAdmission::RetryRole {
                attempt,
                use_saved_permissions: intent["followupSourcePolicy"] != true,
            }),
            ..Default::default()
        };
        if intent["followupRequestId"].is_string() {
            normalize_user_message_presentation(&mut payload)?;
            let delegation = &payload["executionRequest"]["standInDelegation"];
            let user = delegation["userId"]
                .as_i64()
                .ok_or_else(super::stand_in_role_delegation::denied)?;
            let link = self.local_task_link(&task);
            if let Some(link) = link.as_ref() {
                if self.role_attempt_is_admitted(link, user, attempt) {
                    if let Some(receipt) = self.existing_payload_command(&payload, false).await? {
                        return Ok(receipt);
                    }
                }
                self.validate_local_role_attempt_binding(link, intent, user)?;
            }
            self.validate_role_attempt_state(
                link.as_ref(),
                intent,
                user,
                attempt,
                delegation["retrying"] == true,
            )?;
            // The admitted attempt has a durable receipt. Poll native turn
            // admission separately from the MCP stack while retaining the send gate.
            let handler = self.clone();
            let dispatch = tokio::spawn(super::dispatch::boxed_rpc(move || async move {
                let _guard = guard;
                handler
                    .send_message_with_activity_checks(payload, context)
                    .await
            }));
            let _abort_on_drop = AbortRoleDispatch(dispatch.abort_handle());
            return dispatch.await.map_err(|error| {
                AppIpcError::new(
                    "dispatch_rejected",
                    format!("Assistant turn admission: {error}"),
                )
            })?;
        }
        let _guard = guard;
        self.send_message_with_activity_checks(payload, context)
            .await
    }

    pub(super) async fn send_message_from_owner(
        &self,
        payload: Value,
        owner_input: bool,
    ) -> Result<Value, AppIpcError> {
        self.send_owner_message(payload, owner_input.then_some(OwnerMessage::Direct), None)
            .await
    }

    pub(super) async fn send_owner_message(
        &self,
        payload: Value,
        owner: Option<OwnerMessage>,
        submitted: Option<super::submitted_model::SubmittedInterfaceSource<'_>>,
    ) -> Result<Value, AppIpcError> {
        if matches!(owner, Some(OwnerMessage::Direct)) && payload["action"] == "pipeline:confirm" {
            if let Some(binding) = submitted {
                binding.backend(self)?;
                self.validate_submitted_interface(&payload, binding.envelope())?;
            }
            let task = runtime_task_id(&payload)
                .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
            return self
                .advance_personal_pipeline(&task, Some(&payload["expectedStage"]))
                .await;
        }
        self.send_message_with_task_gate(
            payload,
            MessageSendContext {
                owner_message: owner,
                ..Default::default()
            },
            submitted,
            false,
        )
        .await
    }

    pub(super) async fn send_stand_in_followup(
        &self,
        payload: Value,
        scope: Option<ScopedFollowupAdmission>,
    ) -> Result<Value, AppIpcError> {
        let saved_interface = payload["executionRequest"]
            .get(super::submitted_model::BINDING_KEY)
            .is_some();
        self.send_message_with_task_gate(
            payload,
            MessageSendContext {
                stand_in_admission: scope.map(StandInSendAdmission::ScopedFollowup),
                ..Default::default()
            },
            None,
            saved_interface,
        )
        .await
    }

    pub(super) async fn send_portable_continuation(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let scope = super::transcript_sync::require_sync_account_scope(&payload)?;
        let send = payload
            .get("sendParams")
            .filter(|value| value.is_object())
            .ok_or_else(|| AppIpcError::new("bad_request", "sendParams is required"))?;
        let id = runtime_task_id(send)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let id = self.canonical_local_task_id(&id);
        let eligible = self.store.read_task(&id, |task| {
            matches!(task.runtime.as_str(), "codex" | "acp" | "claude_code")
        }) == Some(true)
            && self
                .store
                .sync_enrollment(&id)
                .map_err(|_| {
                    AppIpcError::new(
                        "transcript_read_failed",
                        "Unable to read synchronization enrollment",
                    )
                })?
                .is_some()
            && send.get("action").is_none()
            && request_user_input_response(send).is_none();
        if !eligible {
            return Err(AppIpcError::new(
                "invalid_sync_continuation",
                "This send does not use scoped personal continuation",
            ));
        }
        let proof = payload["verifiedScopeGeneration"]
            .as_str()
            .map(|generation| (scope.to_owned(), generation.to_owned()));
        self.send_message_with_task_gate(
            send.clone(),
            MessageSendContext {
                owner_message: Some(OwnerMessage::Direct),
                portable_scope: proof,
                ..Default::default()
            },
            None,
            false,
        )
        .await
    }

    async fn send_message_with_task_gate(
        &self,
        mut payload: Value,
        mut context: MessageSendContext,
        submitted: Option<super::submitted_model::SubmittedInterfaceSource<'_>>,
        saved_interface: bool,
    ) -> Result<Value, AppIpcError> {
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let prepared = self.prepare_question_reply(&payload).await?;
        let local_task_id = self.canonical_local_task_id(&local_task_id);
        let gate = self.task_send_gate(&local_task_id);
        let _guard = gate.lock().await;
        let _binding = self
            .stage_submitted_send(&mut payload, submitted, &local_task_id)
            .await?;
        if context.stand_in_admission.is_none()
            && !saved_interface
            && !context.from_event
            && prepared.is_none()
        {
            if let Some(receipt) = self
                .append_followup_to_message_sequence(&local_task_id, &payload)
                .await?
            {
                return Ok(receipt);
            }
        }
        context.prepared = prepared;
        self.send_message_with_activity_checks(payload, context)
            .await
    }

    pub(super) fn consume_cancelled_pending_send(
        &self,
        task: &str,
        payload: &Value,
    ) -> Option<Value> {
        let id = string_field(payload, "clientUserMessageId")
            .or_else(|| string_field(payload, "client_user_message_id"))?;
        let mut pending = self
            .cancelled_pending_sends
            .lock()
            .expect("cancelled pending sends lock should not be poisoned");
        let messages = pending.get_mut(task)?;
        if !messages.remove(&id) {
            return None;
        }
        if messages.is_empty() {
            pending.remove(task);
        }
        Some(json!({
            "success": false,
            "accepted": false,
            "taskId": task,
            "runtime": "codex",
            "code": "cancelled",
            "error": "send was cancelled before executor dispatch",
        }))
    }

    pub(super) async fn send_sequence_step_under_gate(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.send_message_with_activity_checks(payload, MessageSendContext::default())
            .await
    }

    pub(super) async fn send_coordination_assessment(
        &self,
        payload: Value,
    ) -> Result<Option<Value>, AppIpcError> {
        let requested_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let id = self.canonical_local_task_id(&requested_id);
        let gate = self.task_send_gate(&id);
        let _guard = gate.lock().await;
        let Some(mut link) = self.local_task_link(&id) else {
            return Err(AppIpcError::new(
                "not_found",
                "Coordinator task no longer exists",
            ));
        };
        if self.is_busy_local_task(&id)
            || link
                .interaction_status
                .as_deref()
                .is_some_and(|status| !status.is_empty())
            || link.status == "archived"
        {
            return Ok(None);
        }
        let origin = &payload["executionRequest"]["origin"];
        let user = super::runtime_owner::runtime_user(origin)?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let state = store
            .stand_in_processing_state(user)
            .map_err(super::stand_in::settings_error)?;
        if id != format!("stand-in-coordinator-{user}")
            || origin["type"] != "stand_in_coordinator"
            || origin["deviceId"] != self.device_id
            || link.runtime_handle["origin"]["type"] != "stand_in_coordinator"
            || link.runtime_handle["origin"]["userId"] != user
            || state["batchId"].is_null()
            || state["batchId"] != origin["batchId"]
        {
            return Err(AppIpcError::new(
                "stale_context",
                "Coordinator batch is no longer current",
            ));
        }
        if runtime_session_id_from_link(&link).is_none() {
            link.thread_id = self.recover_settled_command_session(&id, user)?;
        }
        let needs_native_session = runtime_session_id_from_link(&link).is_none();
        link.runtime_handle["origin"] = origin.clone();
        self.upsert_local_task(link);
        if needs_native_session {
            let mut payload = payload;
            self.bind_stand_in_owner_command(&mut payload, false);
            normalize_user_message_presentation(&mut payload)?;
            return super::dispatch::boxed_rpc(|| {
                self.create_task_after_local_checks(
                    payload,
                    TaskStartInput::Other,
                    None,
                    None,
                    None,
                )
            })
            .await
            .map(Some);
        }
        self.send_message_after_local_checks(payload, None, None)
            .await
            .map(Some)
    }

    async fn send_message_after_local_checks(
        &self,
        payload: Value,
        prepared: Option<PreparedQuestionReply>,
        owner_message: Option<OwnerMessage>,
    ) -> Result<Value, AppIpcError> {
        self.send_message_with_activity_checks(
            payload,
            MessageSendContext {
                owner_message,
                prepared,
                ..Default::default()
            },
        )
        .await
    }

    pub(super) async fn send_identity_activity(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let task = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let prepared = self.prepare_question_reply(&payload).await?;
        let gate = self.task_send_gate(&task);
        let _guard = gate.lock().await;
        self.send_message_with_activity_checks(
            payload,
            MessageSendContext {
                activity: true,
                prepared,
                ..Default::default()
            },
        )
        .await
    }

    async fn send_message_with_activity_checks(
        &self,
        payload: Value,
        context: MessageSendContext,
    ) -> Result<Value, AppIpcError> {
        // All callers hold the task send gate until acceptance is recorded.
        let question = self.unanswered_async_question_reply(&payload)?;
        let dispatch = super::dispatch::boxed_rpc(|| {
            self.dispatch_message_with_activity_checks(payload, context)
        })
        .await?;
        // Retry startup after the send future has returned. Keeping both large
        // poll frames on the worker stack can overflow in debug builds.
        let result = match dispatch {
            MessageDispatch::Completed(receipt) => receipt,
            MessageDispatch::RecoverFailedSession {
                link,
                payload,
                input,
                owner_message,
                local_task_id,
            } => self
                .recover_failed_session_start(link.as_deref(), payload, input, owner_message)
                .await?
                .unwrap_or_else(|| {
                    json!({
                        "success": false,
                        "error": "runtime task session is not ready",
                        "code": "missing_runtime_session",
                        "taskId": local_task_id,
                        "runtime": "codex",
                    })
                }),
        };
        if let Some((task_id, key)) = question {
            if result["accepted"] == true {
                self.store.update_task(&task_id, |link| {
                    if !link.runtime_handle["answeredAsyncQuestions"].is_object() {
                        link.runtime_handle["answeredAsyncQuestions"] = json!({});
                    }
                    link.runtime_handle["answeredAsyncQuestions"][key] = json!(true);
                });
            }
        }
        Ok(result)
    }

    async fn dispatch_message_with_activity_checks(
        &self,
        mut payload: Value,
        context: MessageSendContext,
    ) -> Result<MessageDispatch, AppIpcError> {
        let MessageSendContext {
            activity,
            owner_message,
            from_event,
            prepared,
            portable_scope,
            stand_in_admission,
        } = context;
        let (role_retry_attempt, scoped_followup, role_uses_saved_permissions) =
            match stand_in_admission {
                Some(StandInSendAdmission::RetryRole {
                    attempt,
                    use_saved_permissions,
                }) => (Some(attempt), None, use_saved_permissions),
                Some(StandInSendAdmission::ScopedFollowup(scope)) => (None, Some(scope), false),
                None => (None, None, false),
            };
        let requested_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(
            &requested_task_id,
            runtime_session_id_from_payload(&payload).as_deref(),
        )?;
        let local_task_id = self.canonical_local_task_id(&requested_task_id);
        if local_task_id != requested_task_id {
            replace_runtime_task_id(&mut payload, &local_task_id);
            log_executor_event(
                "runtime work send task alias resolved",
                &[
                    ("requested_task_id", requested_task_id),
                    ("local_task_id", local_task_id.clone()),
                ],
            );
        }
        if let Some(receipt) = self.consume_cancelled_pending_send(&local_task_id, &payload) {
            return Ok(MessageDispatch::Completed(receipt));
        }
        self.bind_stand_in_owner_command(&mut payload, activity);
        normalize_user_message_presentation(&mut payload)?;
        let settles_async_questions =
            super::async_questions::payload_settles_pending_async_questions(
                &payload, from_event, activity,
            );
        if payload.get("resourceEventKeys").is_some() && payload.get("commandId").is_none() {
            payload["commandId"] = payload
                .get("clientUserMessageId")
                .cloned()
                .unwrap_or_else(|| json!(uuid::Uuid::new_v4().to_string()));
        }
        let existing_link = self.store.read_task(&local_task_id, |link| {
            if matches!(link.runtime.as_str(), "claude_code" | "acp")
                && !link.has_platform_history()
            {
                link.shell_execution_snapshot()
            } else {
                link.clone()
            }
        });
        if existing_link
            .as_ref()
            .is_some_and(|link| link.status == "archived" || self.archived_link_is_deleted(link))
        {
            // An ordinary retry with an accepted command ID must return the original receipt.
            // Keep question replies and coordinator refresh side effects behind the archive guard.
            if request_user_input_response(&payload).is_none()
                && execution_request(&payload).is_some()
            {
                if let Some(receipt) = self.existing_payload_command(&payload, from_event).await? {
                    return Ok(MessageDispatch::Completed(receipt));
                }
            }
            return Err(AppIpcError::new(
                "task_archived",
                "Restore the archived task before continuing it",
            ));
        }
        let mut payload = if let Some(link) = existing_link.as_ref().filter(|_| !from_event) {
            self.refresh_project_coordinator_payload(payload, link)
                .await?
        } else {
            payload
        };
        let question_response = request_user_input_response(&payload);
        // Async answers own the saved execution profile. Look up their command
        // only after the reply has restored that profile.
        let async_answer = question_response
            .as_ref()
            .is_some_and(|response| response["delivery"] == "async");
        if !async_answer {
            if let Some(receipt) = self.existing_payload_command(&payload, from_event).await? {
                return Ok(MessageDispatch::Completed(receipt));
            }
        }
        if payload.get("resourceEventKeys").is_some()
            && existing_link
                .as_ref()
                .is_some_and(|link| link.interaction_status.is_some())
        {
            return Err(AppIpcError::new(
                "user_input_pending",
                "Resource events cannot bypass the conversation's pending human input",
            ));
        }
        let start_new_session = self.validate_session_start(existing_link.as_ref(), &payload)?;
        // The desktop delivers an async answer as the next ordinary user message.
        let reply_input = question_response.is_some()
            || existing_link.as_ref().is_some_and(|link| {
                link.interaction_status.as_deref() == Some(INTERACTION_AWAITING_USER_REPLY)
            });
        let owner_input = matches!(owner_message, Some(OwnerMessage::Direct)) && !reply_input;
        let ordinary_input = question_response.is_none();
        if let Some(response) = question_response {
            if async_answer {
                self.apply_prepared_async_question_reply(
                    &local_task_id,
                    &response,
                    &mut payload,
                    prepared,
                )
                .await?;
                if let Some(receipt) = self.existing_payload_command(&payload, from_event).await? {
                    return Ok(MessageDispatch::Completed(receipt));
                }
                if self.is_busy_local_task(&local_task_id) {
                    let guided = self.send_guidance(payload.clone()).await?;
                    if guided["code"] != "no_active_turn" {
                        return Ok(MessageDispatch::Completed(guided));
                    }
                    // Completion can race with delivery; the ordinary send
                    // scheduler accepts the answer after native cleanup.
                }
                self.refresh_persisted_model_credentials(&mut payload)
                    .await?;
            } else {
                if existing_link
                    .as_ref()
                    .is_some_and(|link| link.runtime == "acp" || is_claude_runtime(&link.runtime))
                {
                    return self
                        .respond_to_shell_approval(
                            &local_task_id,
                            &response,
                            matches!(owner_message, Some(OwnerMessage::Direct)),
                            None,
                        )
                        .map(MessageDispatch::Completed);
                }
                if let Some(result) = self
                    .respond_to_child_approval(&local_task_id, &response)
                    .await?
                {
                    return Ok(MessageDispatch::Completed(result));
                }
                return self
                    .send_prepared_question_response(&local_task_id, response, prepared)
                    .map(MessageDispatch::Completed);
            }
        }
        let payload_execution_request = execution_request(&payload);
        let has_execution_request = payload_execution_request.is_some();
        let queue_if_busy = bool_field(&payload, "queueIfBusy")
            .or_else(|| bool_field(&payload, "queue_if_busy"))
            .unwrap_or(false);
        let was_busy = self.is_busy_local_task(&local_task_id)
            || self.native_task_holds_capacity(&local_task_id);
        // Native completion can precede isolated app-server/process cleanup.
        // Admit one continuation through the existing serial scheduler while
        // retaining the old execution's resources until cleanup finishes.
        let completed_native_turn = existing_link.as_ref().is_some_and(|link| {
            crate::runtime_work::lifecycle::native_execution_state(link).is_some_and(|state| {
                state.phase == crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
                    && state.execution_outcome.as_deref() == Some("succeeded")
            })
        }) && self.is_active_local_task(&local_task_id)
            && !self.is_queued_local_task(&local_task_id);
        let replacing_quota_wait = self
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .queued_turns
            .iter()
            .any(|turn| {
                turn.local_task_id == local_task_id
                    && turn.request.extra.contains_key(quota_recovery::MARKER)
            });
        let steer_stand_in = ordinary_input
            && !activity
            && payload["executionRequest"]["dingtalkInquiryFeedback"].is_null()
            && payload["executionRequest"]["issueFeedbackId"].is_null()
            && existing_link.as_ref().is_some_and(|link| {
                match link.runtime_handle["origin"]["type"].as_str() {
                    Some("stand_in_identity") => {
                        owner_input
                            && (payload["source"]["source"] != "im"
                                || !super::super::util::private_stand_in_chat(
                                    &link.runtime_handle["origin"],
                                ))
                    }
                    Some("connection_work" | "dingtalk_work") => from_event,
                    _ => false,
                }
            });
        let active_stand_in = steer_stand_in
            && was_busy
            && !start_new_session
            && existing_link.as_ref().is_some_and(|link| {
                is_codex_runtime(&link.runtime)
                    && stand_in_guidance_during_interaction(link, owner_input)
            });
        // Source follow-ups belong in the durable automatic queue, which waits
        // for unresolved interactions and revalidates authorization at launch.
        let automatic_stand_in_waiting = payload["automaticStandIn"] == true
            && existing_link.as_ref().is_some_and(|link| {
                link.interaction_status
                    .as_deref()
                    .is_some_and(|status| !status.is_empty())
                    && !(from_event
                        && matches!(
                            link.runtime_handle["origin"]["type"].as_str(),
                            Some("connection_work" | "dingtalk_work")
                        ))
            });
        if automatic_stand_in_waiting && !active_stand_in {
            return Ok(MessageDispatch::Completed(stand_in_waiting_for_user()));
        }
        if was_busy
            && !queue_if_busy
            && !steer_stand_in
            && !completed_native_turn
            && !replacing_quota_wait
        {
            return Ok(MessageDispatch::Completed(json!({
                "success": false,
                "error": "runtime task is already running",
                "code": "bad_request",
            })));
        }
        if let Some((link, binding)) = existing_link.as_ref().and_then(|link| {
            link.execution_backend
                .as_ref()
                .filter(|binding| binding.task_id.is_some())
                .map(|binding| (link, binding))
        }) {
            let settled_through =
                settles_async_questions.then(|| self.current_async_question_seq(&local_task_id));
            let receipt = self.send_platform_message(link, binding, &payload).await?;
            if receipt["accepted"] == true {
                if let Some(settled_through) = settled_through {
                    self.settle_pending_async_questions_through(&local_task_id, settled_through);
                }
            }
            return Ok(MessageDispatch::Completed(receipt));
        }
        let workspace_path = existing_link
            .as_ref()
            .map(|link| link.workspace_path.clone())
            .filter(|path| !path.trim().is_empty())
            .or_else(|| workspace_path(&payload))
            .unwrap_or_default();
        let worktrees = self.worktrees.clone();
        let restore_path = PathBuf::from(&workspace_path);
        let restore_result =
            tokio::task::spawn_blocking(move || worktrees.restore_if_known(&restore_path))
                .await
                .map_err(|error| {
                    AppIpcError::new(
                        "worktree_restore_required",
                        format!("Worktree restore task failed: {error}"),
                    )
                })?;
        if let Err(error) = restore_result {
            return Ok(MessageDispatch::Completed(json!({
                "success": false,
                "accepted": false,
                "error": error,
                "code": "worktree_restore_required",
                "taskId": local_task_id,
                "workspacePath": workspace_path,
            })));
        }
        let mut request = payload_execution_request
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        self.ensure_continuation_turn_identity(&local_task_id, &mut request)?;
        if let Some(comment_id) = request
            .extra
            .get("origin")
            .filter(|origin| origin["type"] == "board_comment")
            .and_then(|origin| origin["comment_trigger_message_id"].as_str())
            .map(str::to_owned)
        {
            request
                .extra
                .insert("issue_comment_trigger_id".to_owned(), json!(&comment_id));
            let context = request
                .extra
                .entry("additionalContext")
                .or_insert_with(|| json!({}));
            if let Some(context) = context.as_object_mut() {
                context.insert("wework.issue-reply".into(), json!({
                    "kind": "application",
                    "value": format!("This turn responds to Issue comment {comment_id}. Use this comment ID for an explicit reply if other comments arrive in this turn.")
                }));
            }
        }
        apply_runtime_payload_metadata(&mut request, &payload);
        self.resolve_local_model_reference(&mut request, &local_task_id)?;
        if let Some(receipt) = self.prepare_resource_event_request(&local_task_id, &mut request)? {
            return Ok(MessageDispatch::Completed(receipt));
        }
        if let Some(link) = existing_link.as_ref() {
            super::mcp_apps::append_model_context(&mut request, link);
            // A failed preparation has no session yet. Retry its saved snapshot;
            // established conversations never prepare a new project directory.
            if link.thread_id.is_none() {
                if let Some(definition) = link
                    .runtime_handle
                    .pointer("/executionRequest/deferred_project_environment")
                {
                    request.extra.insert(
                        project_preparation::DEFERRED_ENVIRONMENT.into(),
                        definition.clone(),
                    );
                    request.workspace_source = link
                        .runtime_handle
                        .pointer("/executionRequest/workspace_source")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                }
            }
            set_runtime_task_title(&mut request, &link.title);
            mark_runtime_model_switch(&mut request, link, &payload);
            restore_cloud_project_id(&mut request, &link.runtime_handle);
            restore_origin(&mut request, &link.runtime_handle);
            if let Some(attempt) = role_retry_attempt {
                let delegation = request
                    .extra
                    .get_mut("standInDelegation")
                    .filter(|delegation| delegation["roleDelegation"].is_object())
                    .ok_or_else(super::stand_in_role_delegation::denied)?;
                delegation["attempt"] = json!(attempt);
            }
            if personal_pipeline::waiting_project_pipeline(link)
                && reply_input
                && !super::super::util::is_private_discussion(&request)
            {
                let saved = runtime_event_request_from_link(link);
                let user = saved
                    .extra
                    .get("user_id")
                    .and_then(Value::as_i64)
                    .filter(|id| *id >= 0)
                    .ok_or_else(|| {
                        AppIpcError::new(
                            "permission_denied",
                            "Project execution identity is unavailable",
                        )
                    })?;
                request.extra.insert("user_id".into(), json!(user));
                restore_pipeline_definition(&mut request, link, &saved);
            }
            restore_personal_conversation_team(&mut request, link);
            if !start_new_session && !request.legacy_session_fallback {
                restore_bound_team_home(&mut request, link)?;
            }
            self.refresh_identity_conversation_origin(&mut request, link)?;
            self.apply_shared_stand_in_prompt(&mut request, payload["assistantPrompt"].as_str())?;
            self.refresh_shared_conversation_request(&mut request)
                .await?;
            self.refresh_stand_in_confirmation(&local_task_id, &mut request)?;
        }
        let identity_history_over_capacity = existing_link
            .as_ref()
            .is_some_and(super::super::conversation_sessions::is_identity_conversation)
            && self.assistant_history_over_capacity();
        let rotate_from = if start_new_session || reply_input || from_event {
            None
        } else {
            existing_link
                .as_ref()
                .filter(|link| {
                    identity_history_over_capacity
                        || super::super::conversation_sessions::has_rollout_boundary(link)
                })
                .and_then(|_| self.local_task_link(&local_task_id))
                .and_then(|link| {
                    self.automatic_segment_boundary(&link, &payload, identity_history_over_capacity)
                })
        };
        if identity_history_over_capacity
            && rotate_from.is_none()
            && !start_new_session
            && !reply_input
            && !from_event
        {
            return Err(super::segment_retention::assistant_history_capacity_error());
        }
        // Both explicit and size-triggered boundaries reuse native session start.
        let backend_fallback = request.legacy_session_fallback;
        request.new_session = start_new_session || rotate_from.is_some() || backend_fallback;
        request
            .extra
            .remove(super::conversation_sessions::AUTOMATIC_SEGMENT_FROM);
        if let Some(context) = request
            .extra
            .get_mut("additionalContext")
            .and_then(Value::as_object_mut)
        {
            context.remove(super::conversation_sessions::SEGMENT_CONTEXT);
        }
        if let Some(previous_thread) = rotate_from {
            request.extra.insert(
                super::conversation_sessions::AUTOMATIC_SEGMENT_FROM.into(),
                json!(previous_thread),
            );
            let additional = request
                .extra
                .entry("additionalContext")
                .or_insert_with(|| json!({}));
            if let Some(entries) = additional.as_object_mut() {
                entries.insert(
                    super::conversation_sessions::SEGMENT_CONTEXT.into(),
                    json!({
                        "kind":"application",
                        "value":format!(
                            "This is a new execution segment of the same Wework conversation (task {}). The previous thread is {}. When the user continues earlier work, look up that task's previous messages with the authorized conversation history tools. Reuse the original work task and its authorized scope.",
                            local_task_id, previous_thread,
                        ),
                    }),
                );
            }
        }
        let start_fresh_native_session = request.new_session;
        log_executor_event(
            "runtime continuation session selected",
            &[
                ("local_task_id", local_task_id.clone()),
                ("explicit_new_session", start_new_session.to_string()),
                ("legacy_session_fallback", backend_fallback.to_string()),
                ("new_session", request.new_session.to_string()),
            ],
        );
        if request.runtime_project_key.is_none() {
            request.runtime_project_key = existing_link
                .as_ref()
                .and_then(|link| link.runtime_project_key.clone());
        }
        if request.runtime_workspace_roots.is_empty() {
            request.runtime_workspace_roots = existing_link
                .as_ref()
                .map(|link| link.runtime_workspace_roots.clone())
                .unwrap_or_default();
        }
        if request.system_prompt.trim().is_empty() {
            request.system_prompt = existing_link
                .as_ref()
                .map(|link| link.project_instructions.clone())
                .unwrap_or_default();
        }
        if project_plugin_ids(&request).is_empty() {
            if let Some(plugin_ids) = existing_link
                .as_ref()
                .map(|link| link.project_plugin_ids.clone())
                .filter(|plugin_ids| !plugin_ids.is_empty())
            {
                request
                    .extra
                    .insert("project_plugin_ids".to_owned(), json!(plugin_ids));
            }
        }
        if !workspace_path.is_empty() {
            request.project_workspace_path = Some(workspace_path.clone());
        }
        self.apply_project_workspace_roots(&mut request);
        let pipeline_runtime = existing_link
            .as_ref()
            .and_then(super::personal_pipeline::pipeline_reply_runtime);
        let runtime = pipeline_runtime
            .map(str::to_owned)
            .or_else(|| existing_link.as_ref().map(|link| link.runtime.clone()))
            .or_else(|| string_field(&payload, "runtime"))
            .unwrap_or_else(|| "codex".to_owned());
        if active_stand_in && !start_fresh_native_session {
            if let Some(link) = existing_link.as_ref() {
                let settled_through = settles_async_questions
                    .then(|| self.current_async_question_seq(&local_task_id));
                if let Some(receipt) = self
                    .guide_stand_in_input(link, &payload, &request, owner_input)
                    .await?
                {
                    if receipt["accepted"] == true {
                        if let Some(settled_through) = settled_through {
                            self.settle_pending_async_questions_through(
                                &local_task_id,
                                settled_through,
                            );
                        }
                    }
                    return Ok(MessageDispatch::Completed(receipt));
                }
            }
        }
        if automatic_stand_in_waiting {
            return Ok(MessageDispatch::Completed(stand_in_waiting_for_user()));
        }
        if pipeline_runtime.is_none() {
            self.validate_provider_continuation(
                &runtime,
                existing_link.as_ref(),
                &mut payload,
                &request,
            )?;
        }
        if is_claude_runtime(&runtime) {
            ensure_claude_execution_identity(&local_task_id, &mut request);
            if let Some(session) = existing_link
                .as_ref()
                .filter(|_| !start_fresh_native_session)
                .and_then(super::personal_pipeline::claude_session_for_reply)
            {
                request.inherited_sessions.insert(0, session.clone());
            }
            if request.extra.get("runtime_executable_path").is_none() {
                if let Some(executable_path) = existing_link
                    .as_ref()
                    .and_then(|link| string_field(&link.runtime_handle, "runtimeExecutablePath"))
                {
                    request.extra.insert(
                        "runtime_executable_path".to_owned(),
                        Value::String(executable_path),
                    );
                }
            }
            if request.extra.get("claude_permission_mode").is_none() {
                if let Some(permission_mode) = existing_link
                    .as_ref()
                    .and_then(|link| string_field(&link.runtime_handle, "claudePermissionMode"))
                {
                    request.extra.insert(
                        "claude_permission_mode".to_owned(),
                        Value::String(permission_mode),
                    );
                }
            }
            self.prepare_claude_goal(&local_task_id, &mut request, &payload);
        }
        if let Some((scope, generation)) = portable_scope {
            request.subtask_id = uuid::Uuid::new_v4().to_string();
            self.store
                .enroll_portable_continuation(
                    &local_task_id,
                    &request.subtask_id,
                    &scope,
                    &generation,
                )
                .map_err(|_| {
                    AppIpcError::new(
                        "transcript_write_failed",
                        "Could not save continuation provenance",
                    )
                })?;
        }
        if matches!(runtime.as_str(), "claude_code" | "acp") {
            self.record_shell_user_message(&local_task_id, &workspace_path, &request, &payload);
            let mut turn = SpawnTurnRequest::new(local_task_id.clone(), runtime.clone(), request);
            turn.task_kind = role_retry_attempt.map(|_| RuntimeTaskKind::StandIn);
            let admission = if was_busy {
                TurnAdmission::Queue
            } else {
                TurnAdmission::Normal
            };
            let settled_through =
                settles_async_questions.then(|| self.current_async_question_seq(&local_task_id));
            let permission_source = if !activity
                && !from_event
                && (role_uses_saved_permissions || (owner_input && runtime == "acp"))
            {
                StandInPermissionSource::SavedTask
            } else {
                StandInPermissionSource::SourcePolicy
            };
            self.schedule_turn(turn, admission, permission_source)
                .await?;
            if let Some(settled_through) = settled_through {
                self.settle_pending_async_questions_through(&local_task_id, settled_through);
            }
            let queue_position = self
                .queued_local_task_position(&local_task_id)
                .map(|position| position + 1);
            return Ok(MessageDispatch::Completed(json!({
                "success": true,
                "accepted": true,
                "deviceId": self.device_id,
                "taskId": local_task_id,
                "runtime": runtime,
                "status": if queue_position.is_some() { "queued" } else { "running" },
                "queuePosition": queue_position,
            })));
        }
        let retrying_preparation = request
            .extra
            .contains_key(project_preparation::DEFERRED_ENVIRONMENT);
        let awaiting_identity_start = queue_if_busy
            && was_busy
            && existing_link.as_ref().is_some_and(|link| {
                super::super::conversation_sessions::is_identity_conversation(link)
                    && runtime_session_id_from_link(link).is_none()
            });
        let recovered_link =
            if start_fresh_native_session || retrying_preparation || awaiting_identity_start {
                None
            } else {
                self.recover_send_task_link(&payload, &local_task_id, existing_link.as_ref())
                    .await
            };
        let thread_id = existing_link
            .as_ref()
            .filter(|link| super::super::conversation_sessions::is_identity_conversation(link))
            .and_then(runtime_session_id_from_link)
            .or_else(|| runtime_session_id_from_payload(&payload))
            .or_else(|| {
                existing_link
                    .as_ref()
                    .and_then(runtime_session_id_from_link)
            })
            .or_else(|| {
                recovered_link
                    .as_ref()
                    .and_then(runtime_session_id_from_link)
            });
        let can_start_without_thread = retrying_preparation
            || awaiting_identity_start
            || (start_fresh_native_session && existing_link.is_some());
        if thread_id.is_none() && !can_start_without_thread {
            return Ok(MessageDispatch::RecoverFailedSession {
                link: existing_link.map(Box::new),
                payload,
                input: TaskStartInput::from_message(activity, owner_input),
                owner_message,
                local_task_id,
            });
        }
        let link_for_send = existing_link.as_ref().or(recovered_link.as_ref());
        // Only the saved creation request identifies recoverable native threads.
        let ephemeral = retain_codex_thread_persistence(&mut request, link_for_send);

        let mut fields = task_fields(&request.task_id, &request.subtask_id);
        fields.push(("local_task_id", local_task_id.clone()));
        fields.push(("thread_id", thread_id.clone().unwrap_or_default()));
        fields.push(("workspace_path", workspace_path.clone()));
        fields.push(("has_execution_request", has_execution_request.to_string()));
        fields.push(("prompt_len", prompt_text(&request.prompt).len().to_string()));
        if let Some(cwd) = request.cwd() {
            fields.push(("cwd", cwd.to_owned()));
        }
        fields.push((
            "model_id",
            string_field(&request.model_config, "model_id")
                .or_else(|| string_field(&request.model_config, "modelId"))
                .unwrap_or_default(),
        ));
        log_executor_event("runtime work send prepared", &fields);

        if let Some(turn_id) = retry_source_turn_id(&payload) {
            self.record_superseded_runtime_transcript_turn(&local_task_id, &turn_id);
        }
        self.schedule_worktree_prune();
        let direct_thread_id = thread_id
            .clone()
            .filter(|_| ephemeral && !start_fresh_native_session);
        let resume_thread_id = thread_id.filter(|_| !ephemeral && !start_fresh_native_session);
        let initial_thread_goal = initial_thread_goal_from_payload(&payload);
        let direct_owner_input =
            owner_input && !super::automatic_turns::is_automatic_input(&request);
        payload[super::control::connection_events::OWNER_INPUT] =
            json!(direct_owner_input && !start_new_session);
        self.stamp_stand_in_owner_request(
            &local_task_id,
            &mut request,
            activity,
            direct_owner_input,
        )?;
        let control_target_scope = match &owner_message {
            Some(OwnerMessage::AuthenticatedControl(scope))
                if link_for_send.is_some_and(|link| {
                    super::stand_in_task_permissions::control_target_saved_permissions(
                        link,
                        scope,
                        &self.device_id,
                    )
                }) =>
            {
                Some(scope.clone())
            }
            _ => None,
        };
        let permission_admission = StandInPermissionAdmission::Message {
            owner: owner_message,
            control_target_scope,
            reply: reply_input,
            role_attempt: role_uses_saved_permissions,
            role_result: activity
                && from_event
                && (request
                    .extra
                    .get("standInRoleResultRoot")
                    .is_some_and(Value::is_string)
                    || request
                        .extra
                        .get("runtime_command_id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| {
                            id.starts_with(super::stand_in_subagents::COMMAND_PREFIX)
                        })),
        };
        let turn = SpawnTurnRequest {
            claude_edit: None,
            // A verified retry already restored its origin and advanced only the attempt.
            // Rebinding at admission would replace it with the preceding attempt.
            scoped_followup,
            platform_command: None,
            task_kind: role_retry_attempt.map(|_| RuntimeTaskKind::StandIn),
            local_task_id: local_task_id.clone(),
            runtime: "codex".to_owned(),
            request,
            send_payload: Some(payload),
            direct_thread_id,
            fork_thread_id: None,
            fork_thread_path: None,
            resume_thread_id,
            initial_thread_goal,
        };
        let settled_through =
            settles_async_questions.then(|| self.current_async_question_seq(&local_task_id));
        let permission_source = permission_admission.permission_source(&turn);
        if was_busy && !completed_native_turn {
            self.submit_continuation(turn, permission_source).await?;
        } else {
            self.schedule_turn(turn, TurnAdmission::Normal, permission_source)
                .await?;
        }
        if let Some(settled_through) = settled_through {
            self.settle_pending_async_questions_through(&local_task_id, settled_through);
        }
        let queue_position = self
            .queued_local_task_position(&local_task_id)
            .map(|position| position + 1);

        Ok(MessageDispatch::Completed(json!({
            "success": true,
            "accepted": true,
            "deviceId": self.device_id,
            "taskId": local_task_id,
            "runtime": "codex",
            "status": if queue_position.is_some() { "queued" } else { "running" },
            "queuePosition": queue_position,
        })))
    }

    fn ensure_continuation_turn_identity(
        &self,
        task_id: &str,
        request: &mut ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        let reserved = self
            .store
            .sync_initial_turn_scope(task_id, &request.subtask_id, false)
            .map_err(|_| {
                AppIpcError::new(
                    "transcript_read_failed",
                    "Could not verify the continuation turn identity",
                )
            })?;
        if reserved.is_some()
            || self
                .store
                .has_portable_continuation(task_id, &request.subtask_id)
                .map_err(|_| {
                    AppIpcError::new(
                        "transcript_read_failed",
                        "Unable to read synchronization enrollment",
                    )
                })?
        {
            request.subtask_id = uuid::Uuid::new_v4().to_string();
        }
        Ok(())
    }

    pub(super) async fn interrupt_and_send(&self, payload: Value) -> Result<Value, AppIpcError> {
        let requested_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let local_task_id = self.canonical_local_task_id(&requested_task_id);
        let prepared = self.prepare_question_reply(&payload).await?;
        let gate = self.task_send_gate(&local_task_id);
        let guard = gate.lock().await;
        let thread_id = self
            .store
            .read_task(&local_task_id, |link| {
                interrupt_codex_thread_id(Some(link), &payload)
            })
            .unwrap_or_else(|| interrupt_codex_thread_id(None, &payload));
        self.resolve_pending_request_user_input_for_stop(&local_task_id);
        if let Some(execution_id) = self.active_local_execution_id(&local_task_id) {
            self.request_active_turn_stop(&local_task_id);
            // The stopped worker may need this gate to release its preparation.
            drop(guard);
            let stopped = self
                .abort_local_task_execution_with_timeout(
                    &local_task_id,
                    execution_id,
                    Duration::from_secs(10),
                )
                .await;
            let _guard = gate.lock().await;
            if !stopped {
                // Timeout is not confirmation that the provider stopped. Keep
                // ownership so ordinary admission defers the replacement.
                log_executor_event(
                    "runtime work interrupt stop acknowledgement pending",
                    &[("local_task_id", local_task_id.clone())],
                );
            }
            // Ordinary admission rechecks a newer owner under the reacquired gate.
            return self
                .send_message_after_local_checks(payload, prepared, Some(OwnerMessage::Interrupt))
                .await;
        }
        if let Some(thread_id) = thread_id.as_deref() {
            if self
                .settle_local_execution_from_terminal_codex_turn(
                    &local_task_id,
                    thread_id,
                    "interrupt_and_send_provider_terminal",
                    PROVIDER_STATE_RECONCILIATION_TIMEOUT,
                )
                .await
            {
                return self
                    .send_message_after_local_checks(
                        payload,
                        prepared,
                        Some(OwnerMessage::Interrupt),
                    )
                    .await;
            }
            let provider_stopped = tokio::time::timeout(
                Duration::from_secs(10),
                self.interrupt_codex_active_turn(thread_id),
            )
            .await
            .unwrap_or(false);
            if !provider_stopped {
                log_executor_event(
                    "runtime work provider interrupt cleanup pending",
                    &[("local_task_id", local_task_id.clone())],
                );
            }
        }
        self.send_message_after_local_checks(payload, prepared, Some(OwnerMessage::Interrupt))
            .await
    }

    async fn settle_local_execution_from_terminal_codex_turn(
        &self,
        local_task_id: &str,
        thread_id: &str,
        reason: &str,
        timeout: Duration,
    ) -> bool {
        let Some(expected) = self.local_execution_reconciliation_guard(local_task_id) else {
            return false;
        };
        let thread =
            match tokio::time::timeout(timeout, self.read_codex_recent_turns(thread_id)).await {
                Ok(Ok(thread)) => thread,
                Ok(Err(error)) => {
                    log_executor_event(
                        "runtime work provider state read failed during reconciliation",
                        &[
                            ("local_task_id", local_task_id.to_owned()),
                            ("thread_id", thread_id.to_owned()),
                            ("error", error),
                        ],
                    );
                    return false;
                }
                Err(_) => {
                    log_executor_event(
                        "runtime work provider state read timed out during reconciliation",
                        &[
                            ("local_task_id", local_task_id.to_owned()),
                            ("thread_id", thread_id.to_owned()),
                        ],
                    );
                    return false;
                }
            };
        let Some(status) = thread.terminal_task_status() else {
            return false;
        };
        let Some(confirmed_turn_id) = thread.latest_turn_id.as_deref() else {
            return false;
        };
        self.reconcile_terminal_local_execution(
            local_task_id,
            thread_id,
            status,
            reason,
            &expected,
            confirmed_turn_id,
        )
    }

    async fn interrupt_codex_active_turn(&self, thread_id: &str) -> bool {
        let thread = match self.read_codex_recent_turns(thread_id).await {
            Ok(thread) => thread,
            Err(error) => {
                log_executor_event(
                    "runtime work provider turn read failed before interrupt",
                    &[("thread_id", thread_id.to_owned()), ("error", error)],
                );
                return false;
            }
        };
        let Some(turn_id) = thread.active_turn_id.as_ref().cloned() else {
            return thread.is_idle();
        };
        if let Err(error) = self
            .codex_app_server
            .request(
                "turn/interrupt",
                json!({
                    "threadId": thread_id,
                    "turnId": turn_id,
                }),
            )
            .await
        {
            log_executor_event(
                "runtime work provider turn interrupt failed",
                &[
                    ("thread_id", thread_id.to_owned()),
                    ("turn_id", turn_id),
                    ("error", error),
                ],
            );
            return false;
        }
        for _ in 0..PROVIDER_TURN_INTERRUPT_WAIT_ATTEMPTS {
            match self.read_codex_recent_turns(thread_id).await {
                Ok(thread) if thread.is_idle() => return true,
                Ok(_) => {
                    sleep(Duration::from_millis(PROVIDER_TURN_INTERRUPT_WAIT_MS)).await;
                }
                Err(error) => {
                    log_executor_event(
                        "runtime work provider turn read failed after interrupt",
                        &[("thread_id", thread_id.to_owned()), ("error", error)],
                    );
                    return false;
                }
            }
        }
        false
    }

    pub(super) async fn rollback_task(&self, mut payload: Value) -> Result<Value, AppIpcError> {
        let requested_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let gate = self.task_send_gate(&requested_task_id);
        let _guard = gate.lock().await;
        let existing_link = self.task_link_from_payload(&payload, false).await?;
        let claude = is_claude_runtime(&existing_link.runtime);
        if claude {
            let client_id = string_field(&payload, "clientUserMessageId")
                .filter(|id| !id.is_empty() && id.len() <= 251)
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "Editing requires a client message identity")
                })?;
            payload["commandId"] = json!(format!("edit:{client_id}"));
        } else {
            require_codex_task_action(&existing_link, "Editing a previous turn")?;
        }
        let local_task_id = existing_link.local_task_id.clone();
        if !claude && self.is_busy_local_task(&existing_link.local_task_id) {
            return Ok(json!({
                "success": false,
                "accepted": false,
                "taskId": local_task_id,
                "runtime": existing_link.runtime,
                "error": "runtime task is already running",
                "code": "bad_request",
            }));
        }

        let mut request = execution_request(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
        let workspace_path = (!existing_link.workspace_path.trim().is_empty())
            .then(|| existing_link.workspace_path.clone())
            .or_else(|| workspace_path(&payload))
            .unwrap_or_default();
        restore_request_home_identity(&mut request, &existing_link);
        apply_runtime_payload_metadata(&mut request, &payload);
        set_runtime_task_title(&mut request, &existing_link.title);
        mark_runtime_model_switch(&mut request, &existing_link, &payload);
        restore_cloud_project_id(&mut request, &existing_link.runtime_handle);
        restore_origin(&mut request, &existing_link.runtime_handle);
        self.refresh_identity_conversation_origin(&mut request, &existing_link)?;
        self.refresh_shared_conversation_request(&mut request)
            .await?;
        self.refresh_stand_in_confirmation(&local_task_id, &mut request)?;
        request.new_session = false;
        if !workspace_path.is_empty() {
            request.project_workspace_path = Some(workspace_path.clone());
        }
        let requested_source_turn_id = retry_source_turn_id(&payload).ok_or_else(|| {
            AppIpcError::new(
                "bad_request",
                "retrySourceTurnId is required to edit the last message",
            )
        })?;
        if claude {
            return self
                .schedule_claude_edit(&existing_link, request, &payload, requested_source_turn_id)
                .await;
        }
        let Some(thread_id) = runtime_session_id_from_payload(&payload)
            .or_else(|| runtime_session_id_from_link(&existing_link))
        else {
            return Ok(task_goal_missing_session(&existing_link));
        };

        let source_turn_id = resolve_codex_turn_id(&existing_link, &requested_source_turn_id)
            .unwrap_or(requested_source_turn_id);
        let old_client_message_id =
            string_field(&payload, "messageId").or_else(|| string_field(&payload, "message_id"));

        let mut fields = task_fields(&request.task_id, &request.subtask_id);
        fields.push(("requested_task_id", requested_task_id));
        fields.push(("local_task_id", local_task_id.clone()));
        fields.push(("thread_id", thread_id.clone()));
        fields.push(("retry_source_turn_id", source_turn_id.clone()));
        fields.push(("workspace_path", workspace_path.clone()));
        fields.push(("prompt_len", prompt_text(&request.prompt).len().to_string()));
        if let Some(cwd) = request.cwd() {
            fields.push(("cwd", cwd.to_owned()));
        }
        log_executor_event("runtime work message edit prepared", &fields);

        let uses_ephemeral_codex_thread =
            retain_codex_thread_persistence(&mut request, Some(&existing_link));
        let thread_client = self
            .codex_app_server
            .for_request(&runtime_event_request_from_link(&existing_link))
            .map_err(|error| AppIpcError::new("codex_error", error))?;
        let paginated_history = if uses_ephemeral_codex_thread {
            false
        } else {
            self.codex_thread_uses_paginated_history(&thread_client, &thread_id)
                .await?
        };

        let reverted = if paginated_history {
            self.resume_codex_thread_with_client(&thread_client, &existing_link, &thread_id)
                .await
                .map_err(|error| AppIpcError::new("thread_resume_failed", error))?;
            Some(
                self.revert_codex_thread_for_prompt_edit(
                    &thread_client,
                    &thread_id,
                    &source_turn_id,
                )
                .await?,
            )
        } else {
            let reason = if uses_ephemeral_codex_thread {
                "ephemeral"
            } else {
                "legacy_history"
            };
            log_executor_event(
                "runtime work message edit using replacement turn",
                &[
                    ("local_task_id", local_task_id.clone()),
                    ("thread_id", thread_id.clone()),
                    ("reason", reason.to_owned()),
                ],
            );
            None
        };

        self.mark_task_running_for_send(
            &local_task_id,
            &thread_id,
            &workspace_path,
            &request,
            &payload,
        );
        if let Some(reverted) = reverted {
            self.apply_reverted_thread_state(
                &local_task_id,
                &source_turn_id,
                old_client_message_id.as_deref(),
                reverted,
            )?;
        } else {
            self.record_superseded_runtime_transcript_turn(&local_task_id, &source_turn_id);
        }

        // Persisted edits restore the inference profile after the control-only revert.
        let (direct_thread_id, resume_thread_id) = if uses_ephemeral_codex_thread {
            (Some(thread_id), None)
        } else {
            (None, Some(thread_id))
        };
        self.schedule_turn(
            SpawnTurnRequest {
                claude_edit: None,
                scoped_followup: None,
                platform_command: None,
                task_kind: None,
                local_task_id: local_task_id.clone(),
                runtime: "codex".to_owned(),
                request,
                send_payload: None,
                direct_thread_id,
                fork_thread_id: None,
                fork_thread_path: None,
                resume_thread_id,
                initial_thread_goal: None,
            },
            TurnAdmission::Normal,
            StandInPermissionSource::SavedTask,
        )
        .await?;

        Ok(json!({
            "success": true,
            "accepted": true,
            "deviceId": self.device_id,
            "taskId": local_task_id,
            "runtime": "codex",
        }))
    }

    async fn codex_thread_uses_paginated_history(
        &self,
        client: &CodexAppServerClient,
        thread_id: &str,
    ) -> Result<bool, AppIpcError> {
        let response = client
            .request(
                "thread/read",
                json!({"threadId": thread_id, "includeTurns": false}),
            )
            .await
            .map_err(|error| AppIpcError::new("codex_error", error))?;
        let thread = response.get("thread").unwrap_or(&response);
        Ok(thread.get("historyMode").and_then(Value::as_str) == Some("paginated"))
    }

    async fn revert_codex_thread_for_prompt_edit(
        &self,
        client: &CodexAppServerClient,
        thread_id: &str,
        before_turn_id: &str,
    ) -> Result<CodexThreadRevertResult, AppIpcError> {
        let response = client
            .request(
                "thread/revert",
                json!({"threadId": thread_id, "beforeTurnId": before_turn_id}),
            )
            .await
            .map_err(|error| AppIpcError::new("thread_revert_failed", error))?;
        let thread_path = response
            .pointer("/thread/path")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let previous_turn_id = self
            .latest_retained_turn_id(
                client,
                thread_id,
                response.get("turnsBackwardsCursor").and_then(Value::as_str),
            )
            .await;
        log_executor_event(
            "runtime work message edit reverted",
            &[
                ("thread_id", thread_id.to_owned()),
                ("before_turn_id", before_turn_id.to_owned()),
                ("thread_path_updated", thread_path.is_some().to_string()),
            ],
        );
        Ok(CodexThreadRevertResult {
            thread_path,
            previous_turn_id,
        })
    }

    fn apply_reverted_thread_state(
        &self,
        local_task_id: &str,
        before_turn_id: &str,
        old_client_message_id: Option<&str>,
        reverted: CodexThreadRevertResult,
    ) -> Result<(), AppIpcError> {
        let updated = self
            .store
            .update_task_without_snapshot(local_task_id, |link| {
                prune_reverted_turn_handle(
                    &mut link.runtime_handle,
                    before_turn_id,
                    old_client_message_id,
                );
                if !link.runtime_handle.is_object() {
                    link.runtime_handle = json!({});
                }
                if let Some(handle) = link.runtime_handle.as_object_mut() {
                    handle.remove("cloudTranscript");
                    match reverted.thread_path.as_deref() {
                        Some(path) => {
                            handle.insert("threadPath".to_owned(), json!(path));
                        }
                        None => {
                            handle.remove("threadPath");
                        }
                    }
                    match reverted.previous_turn_id.as_deref() {
                        Some(turn_id) => {
                            handle.insert("lastTurnId".to_owned(), json!(turn_id));
                        }
                        None => {
                            handle.remove("lastTurnId");
                        }
                    }
                }
                clear_transcript_snapshot_messages(&mut link.runtime_handle);
                clear_completed_transcript_messages(&mut link.runtime_handle);
                if let Some(state) = link.execution_state.as_mut() {
                    state.latest_turn_id = reverted.previous_turn_id.clone();
                    state.turn_id = None;
                    state.request_turn_id = None;
                }
            });
        if updated.is_none() {
            return Err(AppIpcError::new(
                "task_not_found",
                "Runtime task disappeared after reverting history",
            ));
        }
        Ok(())
    }

    async fn latest_retained_turn_id(
        &self,
        client: &CodexAppServerClient,
        thread_id: &str,
        cursor: Option<&str>,
    ) -> Option<String> {
        let cursor = cursor?;
        match client
            .request(
                "thread/turns/list",
                json!({
                    "threadId": thread_id,
                    "cursor": cursor,
                    "limit": 1,
                    "sortDirection": "desc",
                    "itemsView": "summary",
                }),
            )
            .await
        {
            Ok(response) => response
                .get("data")
                .and_then(Value::as_array)
                .and_then(|turns| turns.first())
                .and_then(|turn| turn.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            Err(error) => {
                log_executor_event(
                    "runtime work message edit retained turn lookup failed",
                    &[("thread_id", thread_id.to_owned()), ("error", error)],
                );
                None
            }
        }
    }

    async fn guide_stand_in_input(
        &self,
        link: &RuntimeTaskLink,
        payload: &Value,
        request: &ExecutionRequest,
        owner_input: bool,
    ) -> Result<Option<Value>, AppIpcError> {
        use super::command_journal::{CommandState, RuntimeCommand};

        let task = &link.local_task_id;
        // Turn permissions and confirmation reviewers are fixed at launch. If confirmation
        // policy changed in either direction, queue a new turn instead of steering.
        let incoming_ask = payload["origin"]["askBeforeAct"] == true
            || request
                .extra
                .get("origin")
                .is_some_and(|origin| origin["askBeforeAct"] == true);
        let running_ask = link.runtime_handle["executionRequest"]["origin"]["askBeforeAct"] == true;
        if (incoming_ask
            && !running_ask
            && link.runtime_handle["executionRequest"]["runtime_permission_profile"]
                != CODEX_READ_ONLY_PERMISSION_PROFILE)
            || (!incoming_ask
                && running_ask
                && matches!(
                    link.runtime_handle["origin"]["type"].as_str(),
                    Some("connection_work" | "dingtalk_work")
                ))
        {
            return Ok(None);
        }
        if self.wait_for_guidance_turn(task).await.is_none() {
            return Ok(None);
        }
        let prepared_request =
            crate::agents::runtime_capabilities::prepare_runtime_attachments(request.clone()).await;
        let input = crate::agents::codex_guidance_input(&prepared_request)
            .await
            .map_err(|error| AppIpcError::new("guidance_attachment_unavailable", error))?;
        if input.is_empty() {
            return Ok(None);
        }
        let mut presentation = user_message_presentation(payload);
        let id = request
            .extra
            .get("client_user_message_id")
            .cloned()
            .unwrap_or_else(|| json!(uuid::Uuid::new_v4().to_string()));
        let mut context = request
            .extra
            .get("additionalContext")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if let Some(source) = payload.get("source").filter(|source| source.is_object()) {
            context["wework.message-source"] = json!({"kind":"untrusted","value":json!({"source":source["source"],"channel":source["channel_type"],"sender":source["sender_id"]}).to_string()});
        }
        let mut guidance = json!({"taskId":task,"clientGuidanceId":id,"additionalContext":context});
        if let Some(context) = payload.get("conversationContext") {
            guidance["conversationContext"] = context.clone();
        }
        let command = RuntimeCommand::from_turn(
            &SpawnTurnRequest::new(task.clone(), "codex".into(), request.clone()),
            CommandState::RecoveryRequired,
        )?;
        if let Some(command) = &command {
            self.persist_guidance_command(&command.key(), Some(command.clone()))
                .await?;
        }
        if let Some(display) = presentation.as_mut() {
            display["guidance"] = json!(true);
            display["ensureVisible"] = json!(false);
            self.store.update_task_without_snapshot(task, |link| {
                append_runtime_handle_user_message_presentation(
                    &mut link.runtime_handle,
                    display.clone(),
                );
            });
        }
        let mut result = self
            .deliver_guidance(guidance, None, owner_input, true, Some(input))
            .await?;
        match result["code"].as_str() {
            Some("no_active_turn" | "user_input_pending" | "conversation_context_mismatch") => {
                if presentation.is_some() {
                    self.store.update_task_without_snapshot(task, |link| {
                        if let Some(messages) =
                            link.runtime_handle["userMessagePresentations"].as_array_mut()
                        {
                            messages.retain(|message| message["clientUserMessageId"] != id);
                        }
                    });
                }
                if let Some(command) = command {
                    self.persist_guidance_command(&command.key(), None).await?;
                }
                Ok(None)
            }
            _ if result["accepted"] == true => {
                if let Some(mut presentation) = presentation {
                    presentation["turnId"] = result["turnId"].clone();
                    self.store.update_task_without_snapshot(task, |link| {
                        retain_stand_in_guidance_source(link, &result["turnId"], &presentation);
                        append_runtime_handle_user_message_presentation(
                            &mut link.runtime_handle,
                            presentation,
                        );
                    });
                    emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
                }
                if let Some(command) = command {
                    let key = command.key();
                    self.persist_guidance_command(
                        &key,
                        Some(command.settle_guidance(string_field(&result, "turnId"))),
                    )
                    .await?;
                }
                result["guided"] = json!(true);
                Ok(Some(result))
            }
            _ if command.is_some() => Err(AppIpcError::new(
                "command_recovery_required",
                "The current turn could not confirm delivery. Review the conversation before retrying.",
            )),
            _ => Ok(Some(result)),
        }
    }

    pub(super) async fn send_guidance(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.send_guidance_with_context(payload, None, false).await
    }

    pub(super) async fn send_guidance_with_context(
        &self,
        payload: Value,
        event_operation: Option<&str>,
        owner_input: bool,
    ) -> Result<Value, AppIpcError> {
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let owner_input = owner_input
            && payload.get("issueCommentId").is_none()
            && self.store.read_task(&local_task_id, |link| {
                link.interaction_status.as_deref() == Some(INTERACTION_AWAITING_USER_REPLY)
            }) != Some(true);
        let message = string_field(&payload, "message")
            .or_else(|| string_field(&payload, "guidance"))
            .unwrap_or_default();
        let attachments = payload
            .get("attachments")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        if message.is_empty() && attachments.is_empty() && payload.get("attachmentIds").is_none() {
            return Err(AppIpcError::new(
                "bad_request",
                "message or attachment is required",
            ));
        }
        let mut payload = payload;
        payload["message"] = json!(message);
        log_executor_event(
            "runtime guidance requested",
            &[("local_task_id", local_task_id.clone())],
        );
        // deliver_guidance materializes remote attachments and records the
        // user-visible guidance presentation for every direct send.
        self.deliver_guidance(payload, event_operation, owner_input, false, None)
            .await
    }

    pub(super) async fn deliver_guidance(
        &self,
        payload: Value,
        event_operation: Option<&str>,
        owner_input: bool,
        preserve_interaction: bool,
        prepared_steer_input: Option<Vec<Value>>,
    ) -> Result<Value, AppIpcError> {
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let Some((thread_id, mut turn_id)) = self.wait_for_guidance_turn(&local_task_id).await
        else {
            log_executor_event(
                "runtime guidance rejected",
                &[
                    ("local_task_id", local_task_id.clone()),
                    ("code", "no_active_turn".to_owned()),
                    (
                        "active_local_task",
                        self.is_active_local_task(&local_task_id).to_string(),
                    ),
                ],
            );
            return Ok(json!({
                "success": false,
                "accepted": false,
                "error": "no active turn to guide",
                "code": "no_active_turn",
                "taskId": local_task_id,
                "runtime": "codex",
            }));
        };

        if let Some(failure) = self.guidance_conversation_context_failure(&local_task_id, &payload)
        {
            return Ok(failure);
        }
        if preserve_interaction
            && self.store.read_task(&local_task_id, |link| {
                !stand_in_guidance_during_interaction(link, owner_input)
            }) == Some(true)
        {
            return Ok(json!({"accepted":false,"code":"user_input_pending"}));
        }
        self.validate_event_guidance(&local_task_id, &thread_id, event_operation)?;
        let guidance_id = string_field(&payload, "client_guidance_id")
            .or_else(|| string_field(&payload, "clientGuidanceId"))
            .unwrap_or_else(|| format!("guidance-{}", now_ms()));
        let message = string_field(&payload, "message")
            .or_else(|| string_field(&payload, "guidance"))
            .map(|value| value.trim().to_owned())
            .unwrap_or_default();
        let attachments = payload
            .get("attachments")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let direct_guidance = prepared_steer_input.is_none();
        let steer_input = match prepared_steer_input {
            Some(input) => input,
            None => {
                self.prepare_guidance_input(
                    &local_task_id,
                    &guidance_id,
                    &message,
                    &payload,
                    attachments,
                )
                .await?
            }
        };
        let issue_comment = payload["issueCommentId"]
            .as_str()
            .filter(|comment| *comment == guidance_id.as_str());
        if let Some(comment) = issue_comment {
            if self.store.read_task(&local_task_id, |link| {
                link.interaction_status
                    .as_deref()
                    .is_some_and(|value| !value.is_empty())
            }) == Some(true)
            {
                return Ok(json!({
                    "success": false,
                    "accepted": false,
                    "code": "user_input_pending",
                    "taskId": local_task_id,
                }));
            }
            self.set_public_issue_guidance_target(&local_task_id, &turn_id, comment, true);
        }
        let additional_context = payload
            .get("additionalContext")
            .or_else(|| payload.get("additional_context"))
            .filter(|value| value.is_object())
            .cloned();
        self.invalidate_portable_codex_provenance(&local_task_id, Some(&turn_id))?;
        self.record_guidance_references(
            &local_task_id,
            &thread_id,
            &turn_id,
            additional_context.as_ref(),
        );
        let settles_async_questions = !preserve_interaction
            && event_operation.is_none()
            && issue_comment.is_none()
            && super::async_questions::payload_settles_pending_async_questions(
                &payload, false, false,
            );
        let settled_through =
            settles_async_questions.then(|| self.current_async_question_seq(&local_task_id));
        let steer_result = self
            .codex_app_server
            .steer_turn(
                &thread_id,
                &turn_id,
                Some(guidance_id.clone()),
                Value::Array(steer_input.clone()),
                additional_context.clone(),
            )
            .await;
        let steer_result = match steer_result {
            Err(error) => {
                if let Some(comment) = issue_comment {
                    self.set_public_issue_guidance_target(&local_task_id, &turn_id, comment, false);
                }
                let Some(actual_turn_id) = active_turn_id_from_steer_mismatch(&error) else {
                    return Ok(runtime_guidance_failure(
                        &local_task_id,
                        &thread_id,
                        &turn_id,
                        error,
                    ));
                };
                if actual_turn_id == turn_id {
                    return Ok(runtime_guidance_failure(
                        &local_task_id,
                        &thread_id,
                        &turn_id,
                        error,
                    ));
                }
                if let Some(failure) =
                    self.guidance_conversation_context_failure(&local_task_id, &payload)
                {
                    return Ok(failure);
                }
                if preserve_interaction
                    && self.store.read_task(&local_task_id, |link| {
                        !stand_in_guidance_during_interaction(link, owner_input)
                    }) == Some(true)
                {
                    return Ok(json!({"accepted":false,"code":"user_input_pending"}));
                }
                self.validate_event_guidance(&local_task_id, &thread_id, event_operation)?;
                log_executor_event(
                    "runtime guidance active turn corrected",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("thread_id", thread_id.clone()),
                        ("previous_turn_id", turn_id.clone()),
                        ("turn_id", actual_turn_id.clone()),
                    ],
                );
                turn_id = actual_turn_id.clone();
                if let Some(comment) = issue_comment {
                    self.set_public_issue_guidance_target(
                        &local_task_id,
                        &actual_turn_id,
                        comment,
                        true,
                    );
                }
                self.invalidate_portable_codex_provenance(&local_task_id, Some(&actual_turn_id))?;
                self.record_guidance_references(
                    &local_task_id,
                    &thread_id,
                    &actual_turn_id,
                    additional_context.as_ref(),
                );
                self.codex_app_server
                    .steer_turn(
                        &thread_id,
                        &actual_turn_id,
                        Some(guidance_id.clone()),
                        Value::Array(steer_input),
                        additional_context,
                    )
                    .await
            }
            result => result,
        };
        match steer_result {
            Ok(turn_id) => {
                if direct_guidance && event_operation.is_none() && issue_comment.is_none() {
                    self.record_guidance_presentation(
                        &local_task_id,
                        &turn_id,
                        &guidance_id,
                        &message,
                        attachments,
                    );
                }
                if !preserve_interaction && event_operation.is_none() && issue_comment.is_none() {
                    self.settle_guidance_interaction_through(&local_task_id, settled_through);
                }
                if owner_input {
                    self.resume_goal_after_owner_input(&local_task_id, &thread_id);
                }
                log_executor_event(
                    "runtime guidance accepted",
                    &[
                        ("local_task_id", local_task_id.clone()),
                        ("thread_id", thread_id.clone()),
                        ("turn_id", turn_id.clone()),
                    ],
                );
                Ok(json!({
                    "success": true,
                    "accepted": true,
                    "guidance_id": guidance_id,
                    "guidanceId": guidance_id,
                    "taskId": local_task_id,
                    "turnId": turn_id,
                    "runtime": "codex",
                }))
            }
            Err(error) => {
                if let Some(comment) = issue_comment {
                    self.set_public_issue_guidance_target(&local_task_id, &turn_id, comment, false);
                }
                Ok(runtime_guidance_failure(
                    &local_task_id,
                    &thread_id,
                    &turn_id,
                    error,
                ))
            }
        }
    }

    async fn prepare_guidance_input(
        &self,
        task_id: &str,
        guidance_id: &str,
        message: &str,
        payload: &Value,
        attachments: &[Value],
    ) -> Result<Vec<Value>, AppIpcError> {
        let unavailable = |error| AppIpcError::new("guidance_attachment_unavailable", error);
        let attachment_ids = attachments
            .iter()
            .map(|attachment| id_field(attachment, "id")?.parse::<i64>().ok())
            .collect::<Option<HashSet<_>>>()
            .ok_or_else(|| unavailable("One or more attachments are unavailable".to_owned()))?;
        if payload["attachmentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|id| {
                let id = id.as_i64().or_else(|| id.as_str()?.parse().ok());
                !id.is_some_and(|id| attachment_ids.contains(&id))
            })
        {
            return Err(unavailable(
                "One or more attachments are unavailable".to_owned(),
            ));
        }
        let download = &payload["attachmentDownload"];
        let mut request = ExecutionRequest {
            task_id: task_id.to_owned(),
            subtask_id: guidance_id.to_owned(),
            project_workspace_path: self
                .store
                .read_task(task_id, |link| link.workspace_path.clone()),
            auth_token: string_field(download, "authToken"),
            backend_url: string_field(download, "backendUrl"),
            prompt: json!(message),
            ..ExecutionRequest::default()
        };
        request
            .extra
            .insert("attachments".to_owned(), json!(attachments));
        let request =
            crate::agents::runtime_capabilities::prepare_runtime_attachments(request).await;
        let input = crate::agents::codex_guidance_input(&request)
            .await
            .map_err(unavailable)?;
        if input.is_empty() {
            return Err(AppIpcError::new(
                "bad_request",
                "message or attachment is required",
            ));
        }
        Ok(input)
    }

    fn record_guidance_presentation(
        &self,
        task_id: &str,
        turn_id: &str,
        guidance_id: &str,
        message: &str,
        attachments: &[Value],
    ) {
        let payload = json!({"clientUserMessageId": guidance_id, "message": message, "attachments": attachments});
        if let Some(mut presentation) = user_message_presentation(&payload) {
            presentation["turnId"] = json!(turn_id);
            presentation["ensureVisible"] = json!(false);
            presentation["restoreContent"] = json!(true);
            presentation["guidance"] = json!(true);
            presentation["runtimeGuidance"] = json!(true);
            self.store.update_task_without_snapshot(task_id, |link| {
                append_runtime_handle_user_message_presentation(
                    &mut link.runtime_handle,
                    presentation,
                );
            });
        }
    }

    fn validate_event_guidance(
        &self,
        task: &str,
        thread: &str,
        operation: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let Some(operation) = operation else {
            return Ok(());
        };
        let link = self
            .store
            .get_task_summary(task)
            .ok_or_else(|| AppIpcError::new("not_found", "Event conversation is unavailable"))?;
        self.validate_event_input_session(task, Some(operation), &link)?;
        if runtime_session_id_from_link(&link).as_deref() != Some(thread) {
            return Err(AppIpcError::new(
                "native_session_changed",
                "The event's native session changed",
            ));
        }
        if link.interaction_status.is_some() {
            return Err(AppIpcError::new(
                "user_input_pending",
                "Event guidance must wait for the conversation's human participation",
            ));
        }
        Ok(())
    }

    fn guidance_conversation_context_failure(&self, task: &str, payload: &Value) -> Option<Value> {
        let private = self.runtime_task_is_private_discussion(task);
        (private != (payload["conversationContext"] == "private_discussion")).then(|| {
            json!({
                "success":false,"accepted":false,"taskId":task,"runtime":"codex",
                "code":"conversation_context_mismatch",
                "error":"This message has a different conversation context from the active turn. Queue it or interrupt to start a new turn."
            })
        })
    }

    pub(super) async fn compact_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let link = self.task_link_from_payload(&payload, false).await?;
        require_codex_task_action(&link, "Context compaction")?;
        let Some(thread_id) = runtime_session_id_from_payload(&payload)
            .or_else(|| runtime_session_id_from_link(&link))
        else {
            return Ok(task_action_failure(
                &link,
                "runtime task session is not ready".to_owned(),
            ));
        };

        let mut request = runtime_model_request(&link, &payload)?;
        crate::runtime_work::api_context::bind_task_identity(
            &mut request,
            &self.device_id,
            &link.local_task_id,
        );
        self.apply_backend_connection(&mut request);
        let client = match self.codex_app_server.for_request(&request) {
            Ok(client) => client,
            Err(error) => return Ok(task_action_failure(&link, error)),
        };
        let handler = self.clone();
        let action_client = client.clone();
        client
            .run_owned_thread_action(thread_id.clone(), async move {
                handler
                    .compact_codex_task(&action_client, &link, &local_task_id, &thread_id, request)
                    .await
            })
            .await
            .map_err(|error| AppIpcError::new("internal_error", error.to_string()))?
    }

    async fn compact_codex_task(
        &self,
        client: &CodexAppServerClient,
        link: &RuntimeTaskLink,
        local_task_id: &str,
        thread_id: &str,
        mut request: ExecutionRequest,
    ) -> Result<Value, AppIpcError> {
        let gateway_credentials = crate::agents::model_gateway::credentials(
            &self.backend_connection,
            &mut request,
            link.gateway_binding.as_ref(),
            false,
        )
        .await
        .map_err(|error| AppIpcError::new("model_route_failed", error))?
        .map(|(credentials, _)| credentials);
        self.register_thread_event_route(
            thread_id,
            link.local_task_id.clone(),
            request.clone(),
            true,
        );
        self.ensure_notification_router().await;
        let thread_path = runtime_thread_path_from_link(link);
        let mut registration = None;
        let resumed = {
            let gate = self.task_send_gate(&format!("goal-status:{local_task_id}"));
            let _guard = gate.lock().await;
            let _mutation = self.begin_goal_status_mutation(local_task_id);
            client
                .resume_thread_for_model_action(
                    &request,
                    gateway_credentials,
                    thread_id,
                    thread_path.as_deref(),
                    |prepared| {
                        self.retain_goal_model_route(thread_id, prepared.clone());
                        registration = prepared;
                    },
                )
                .await
        };
        let thread_id = match resumed {
            Ok(thread_id) => thread_id,
            // An ambiguous resume may still activate a Goal. An inactive read
            // issued before that resume settles cannot release its registration.
            Err(error) => return Ok(task_action_failure(link, error)),
        };
        self.register_thread_event_route(&thread_id, link.local_task_id.clone(), request, true);
        let result = self
            .run_context_compaction(client, link, local_task_id, thread_id.clone())
            .await;
        // Settle the shared registration only from a current native Goal snapshot.
        // The local registration also covers compaction if a Goal stops mid-action.
        if registration.is_some() {
            let projection = self.begin_goal_status_read(local_task_id);
            if let Ok(snapshot) = client
                .request("thread/goal/get", json!({"threadId": thread_id}))
                .await
            {
                if let Some(goal) = snapshot.get("goal") {
                    projection.apply_if_current(|| {
                        self.hydrate_runtime_task_goal_status(
                            local_task_id,
                            string_field(goal, "status"),
                        );
                    });
                }
            }
        }
        result
    }

    async fn run_context_compaction(
        &self,
        client: &CodexAppServerClient,
        link: &RuntimeTaskLink,
        local_task_id: &str,
        thread_id: String,
    ) -> Result<Value, AppIpcError> {
        let previous_turn_id = match self
            .read_codex_recent_turns_with_client(client, &thread_id)
            .await
        {
            Ok(thread) => thread.latest_turn_id,
            Err(error) => return Ok(task_action_failure(link, error)),
        };
        log_executor_event(
            "context compaction requested",
            &[
                ("thread_id", thread_id.clone()),
                (
                    "previous_turn_id",
                    previous_turn_id.clone().unwrap_or_default(),
                ),
                ("dedicated_home", client.has_dedicated_home().to_string()),
            ],
        );
        // History can briefly label a newly admitted turn as interrupted.
        // Subscribe before starting it and settle only on native completion.
        let notifications = match client.subscribe_thread_notifications(&thread_id).await {
            Ok(receiver) => receiver,
            Err(error) => return Ok(task_action_failure(link, error)),
        };
        match client
            .request(
                "thread/compact/start",
                json!({"threadId": thread_id.clone()}),
            )
            .await
        {
            Ok(_) => {
                let (turn_id, item_id) = match wait_for_context_compaction(
                    |message| {
                        if client.has_dedicated_home() {
                            self.route_codex_notification(message.clone());
                        }
                    },
                    notifications,
                    &thread_id,
                    previous_turn_id.as_deref(),
                )
                .await
                {
                    Ok(completion) => completion,
                    Err(error) => return Ok(task_action_failure(link, error)),
                };
                self.store.update_task(local_task_id, |stored| {
                    stored.updated_at = now_ms();
                });
                let mut response = task_action_success(link);
                if let Some(response) = response.as_object_mut() {
                    response.insert("turnId".to_owned(), Value::String(turn_id));
                    response.insert("compactionItemId".to_owned(), Value::String(item_id));
                }
                Ok(response)
            }
            Err(error) => Ok(task_action_failure(link, error)),
        }
    }

    pub(super) async fn resume_codex_thread_for_action(
        &self,
        link: &RuntimeTaskLink,
        thread_id: &str,
    ) -> Result<String, String> {
        let client = self
            .codex_app_server
            .for_request(&runtime_event_request_from_link(link))?;
        self.resume_codex_thread_with_client(&client, link, thread_id)
            .await
    }

    async fn resume_codex_thread_with_client(
        &self,
        client: &CodexAppServerClient,
        link: &RuntimeTaskLink,
        thread_id: &str,
    ) -> Result<String, String> {
        let mut request = runtime_event_request_from_link(link);
        // Execution identities are intentionally omitted from the persisted profile.
        // Rebind the authoritative owner before rebuilding managed MCP services.
        crate::runtime_work::api_context::bind_task_identity(
            &mut request,
            &self.device_id,
            &link.local_task_id,
        );
        self.apply_backend_connection(&mut request);
        let mut params = Map::new();
        params.insert("threadId".to_owned(), Value::String(thread_id.to_owned()));
        params.insert(
            "approvalPolicy".to_owned(),
            codex_runtime_approval_policy(&request),
        );
        params.insert("excludeTurns".to_owned(), Value::Bool(true));
        if !link.workspace_path.trim().is_empty() {
            params.insert("cwd".to_owned(), Value::String(link.workspace_path.clone()));
        }
        if let Some(thread_path) = runtime_thread_path_from_link(link) {
            params.insert("path".to_owned(), Value::String(thread_path));
        }

        self.register_thread_event_route_from_store(thread_id);
        self.ensure_notification_router().await;
        let response = client.resume_thread_for_action(&request, params).await?;
        Ok(response
            .get("thread")
            .and_then(|thread| string_field(thread, "id"))
            .unwrap_or_else(|| thread_id.to_owned()))
    }

    pub(super) async fn cancel_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        self.cancel_task_with_timeout(payload, Duration::from_secs(10))
            .await
    }

    pub(super) async fn cancel_task_with_timeout(
        &self,
        payload: Value,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        self.cancel_task_with_stop_policy(payload, stop_timeout, false, None)
            .await
    }

    pub(super) async fn cancel_task_with_stop_policy(
        &self,
        payload: Value,
        stop_timeout: Duration,
        require_stopped: bool,
        role_attempt: Option<u64>,
    ) -> Result<Value, AppIpcError> {
        let requested_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        self.require_device_task_address(
            &requested_task_id,
            runtime_session_id_from_payload(&payload).as_deref(),
        )?;
        let local_task_id = self.canonical_local_task_id(&requested_task_id);
        let pending_client_user_message_id = string_field(&payload, "clientUserMessageId")
            .or_else(|| string_field(&payload, "client_user_message_id"));
        // A preparation can own the send gate while awaiting cancellable provider I/O.
        let stopped_preparation = self
            .stop_preparing_turn_before_send_gate(
                &local_task_id,
                role_attempt,
                pending_client_user_message_id.as_deref(),
            )
            .await?;
        if stopped_preparation {
            // The notified owner cleans up its own preparation and queue reservation.
            // Acknowledgement must not wait behind another send or touch its state.
            return Ok(match self.local_task_link(&local_task_id) {
                Some(link) => task_action_success(&link),
                None => json!({
                    "success": true,
                    "accepted": true,
                    "taskId": local_task_id,
                    "runtime": "codex",
                }),
            });
        }
        let send_gate = self.task_send_gate(&local_task_id);
        let _send_guard = send_gate.lock().await;
        self.check_role_stop_attempt(&local_task_id, role_attempt)?;
        if let Some(message_id) = pending_client_user_message_id {
            return self
                .cancel_client_message(&local_task_id, &message_id, role_attempt, stop_timeout)
                .await;
        }
        if let Err(error) = self.invalidate_stand_in_owner_request(&local_task_id) {
            self.cancel_preparing_turn(&local_task_id);
            self.request_active_turn_stop(&local_task_id);
            self.resolve_pending_request_user_input_for_stop(&local_task_id);
            return Err(error);
        }
        let link = self.local_task_link(&local_task_id);
        let thread_id = link.as_ref().and_then(runtime_session_id_from_link);
        let is_codex = link
            .as_ref()
            .is_none_or(|link| link.runtime.eq_ignore_ascii_case("codex"));
        let had_active_local_execution = self.is_active_local_task(&local_task_id);
        self.resolve_pending_request_user_input_for_stop(&local_task_id);
        let removed_queued = self.remove_queued_turn(&local_task_id).await?;
        if removed_queued && require_stopped {
            while self.remove_queued_turn(&local_task_id).await? {}
        }
        if removed_queued && (!require_stopped || !had_active_local_execution) {
            return Ok(match link {
                Some(link) => task_action_success(&link),
                None => json!({
                    "success": true,
                    "accepted": true,
                    "taskId": local_task_id,
                    "runtime": "codex",
                }),
            });
        }
        if !had_active_local_execution {
            if let Some(waiting) = link
                .as_ref()
                .filter(|link| personal_pipeline::waiting_project_pipeline(link))
            {
                self.settle_cancelled_idle_task(&local_task_id, thread_id);
                self.finish_queue_run(
                    &local_task_id,
                    &runtime_event_request_from_link(waiting),
                    AutomationRunStatus::Cancelled,
                    Some("cancelled".into()),
                    None,
                );
                return Ok(task_action_success(
                    &self
                        .local_task_link(&local_task_id)
                        .unwrap_or_else(|| waiting.clone()),
                ));
            }
        }
        let cancelled_preparing_turn = self.cancel_preparing_turn(&local_task_id);
        if cancelled_preparing_turn {
            self.request_active_turn_stop(&local_task_id);
            return Ok(match link {
                Some(link) => task_action_success(&link),
                None => json!({
                    "success": true,
                    "accepted": true,
                    "taskId": local_task_id,
                    "runtime": "codex",
                }),
            });
        }
        let had_active_local_execution =
            self.request_active_turn_stop(&local_task_id) || had_active_local_execution;
        if is_codex && !had_active_local_execution {
            if let Some(thread_id) = thread_id.as_deref() {
                if self
                    .settle_local_execution_from_terminal_codex_turn(
                        &local_task_id,
                        thread_id,
                        "cancel_provider_terminal",
                        PROVIDER_STATE_RECONCILIATION_TIMEOUT.min(stop_timeout),
                    )
                    .await
                {
                    return Ok(match self.local_task_link(&local_task_id).or(link) {
                        Some(link) => task_action_success(&link),
                        None => json!({
                            "success": true,
                            "accepted": true,
                            "taskId": local_task_id,
                            "runtime": "codex",
                        }),
                    });
                }
            }
        }
        let local_stop = self.abort_active_turn_with_timeout(&local_task_id, stop_timeout);
        let provider_stop = async {
            match (is_codex, had_active_local_execution, thread_id.as_deref()) {
                (true, false, Some(thread_id)) => {
                    tokio::time::timeout(stop_timeout, self.interrupt_codex_active_turn(thread_id))
                        .await
                        .unwrap_or(false)
                }
                _ => true,
            }
        };
        let (local_stopped, provider_stopped) = tokio::join!(local_stop, provider_stop);
        let cleanup_pending = !local_stopped || !provider_stopped;

        Ok(match self.local_task_link(&local_task_id).or(link) {
            Some(link) => {
                let mut response = task_action_success(&link);
                response["cleanupPending"] = Value::Bool(cleanup_pending);
                response
            }
            None => json!({
                "success": true,
                "accepted": true,
                "taskId": local_task_id,
                "runtime": "codex",
                "cleanupPending": cleanup_pending,
            }),
        })
    }

    async fn cancel_client_message(
        &self,
        task_id: &str,
        message_id: &str,
        role_attempt: Option<u64>,
        stop_timeout: Duration,
    ) -> Result<Value, AppIpcError> {
        let mut cleanup_pending = false;
        if !self
            .remove_queued_turn_for_client_message(task_id, message_id)
            .await?
            && !self
                .stop_preparing_turn_before_send_gate(task_id, role_attempt, Some(message_id))
                .await?
        {
            let execution_id = self
                .active_local_executions
                .lock()
                .expect("active local execution map lock should not be poisoned")
                .get(task_id)
                .filter(|active| {
                    active.request.as_ref().and_then(|request| {
                        request
                            .extra
                            .get("client_user_message_id")
                            .and_then(Value::as_str)
                    }) == Some(message_id)
                })
                .map(|active| active.execution_id);
            if let Some(execution_id) = execution_id {
                cleanup_pending = !self
                    .abort_local_task_execution_with_timeout(task_id, execution_id, stop_timeout)
                    .await;
            } else {
                self.cancelled_pending_sends
                    .lock()
                    .expect("cancelled pending sends lock should not be poisoned")
                    .entry(task_id.to_owned())
                    .or_default()
                    .insert(message_id.to_owned());
                // A pre-dispatch cancellation settles an otherwise idle task.
                // A different queued, preparing or running turn keeps ownership.
                let _operation = self.turn_queue_operation.lock().await;
                if let Some(link) = self.local_task_link(task_id).filter(|link| {
                    !link.running
                        && link.completed_at.is_none()
                        && link.interaction_status.is_none()
                        && matches!(link.status.as_str(), "active" | "pending")
                        && !self.is_busy_local_task(task_id)
                        && !self
                            .turn_scheduler
                            .lock()
                            .expect("runtime turn scheduler lock should not be poisoned")
                            .active_task_ids
                            .contains_key(task_id)
                }) {
                    self.settle_cancelled_idle_task(task_id, runtime_session_id_from_link(&link));
                }
            }
        }
        let mut response = self
            .local_task_link(task_id)
            .as_ref()
            .map(task_action_success)
            .unwrap_or_else(|| {
                json!({
                    "success": true, "accepted": true, "taskId": task_id, "runtime": "codex",
                })
            });
        response["cleanupPending"] = Value::Bool(cleanup_pending);
        Ok(response)
    }

    pub(super) async fn force_start_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let runtime = self
            .store
            .get_task(&local_task_id)
            .map(|link| link.runtime)
            .unwrap_or_else(|| "codex".to_owned());
        if !self.drain_queued_turns(Some(&local_task_id)).await? {
            return Ok(json!({
                "success": false,
                "accepted": false,
                "taskId": local_task_id,
                "runtime": runtime,
                "error": "runtime task is not queued",
                "code": "not_queued",
            }));
        }
        Ok(json!({
            "success": true,
            "accepted": true,
            "started": true,
            "queued": false,
            "taskId": local_task_id,
            "runtime": runtime,
        }))
    }

    pub(super) async fn reorder_queued_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let local_task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let runtime = self
            .store
            .get_task(&local_task_id)
            .map(|link| link.runtime)
            .unwrap_or_else(|| "codex".to_owned());
        let target_position = integer_field(&payload, "queuePosition")
            .or_else(|| integer_field(&payload, "queue_position"))
            .ok_or_else(|| AppIpcError::new("bad_request", "queuePosition is required"))?;
        if target_position < 1 {
            return Err(AppIpcError::new(
                "bad_request",
                "queuePosition must be at least 1",
            ));
        }
        let _operation = self.turn_queue_operation.lock().await;
        let (previous, ordered_task_ids, reordered) = {
            let mut scheduler = self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned");
            if scheduler.queued_position(&local_task_id).is_none() {
                return Ok(json!({
                    "success": false,
                    "accepted": false,
                    "taskId": local_task_id,
                    "runtime": runtime,
                    "error": "runtime task is not queued",
                    "code": "not_queued",
                }));
            }
            let reordered = scheduler
                .reordered_queue(&local_task_id, target_position as usize)
                .map_err(|error| AppIpcError::new("runtime_queue_failed", error))?;
            let previous = scheduler.clone();
            scheduler.queued_turns.replace(reordered.clone());
            let ordered_task_ids = scheduler
                .queued_turns
                .iter()
                .map(|turn| turn.local_task_id.clone())
                .collect::<Vec<_>>();
            (previous, ordered_task_ids, reordered)
        };
        if let Err(error) = self
            .persist_turn_queue(reordered, Some(&previous), &[])
            .await
        {
            *self
                .turn_scheduler
                .lock()
                .expect("runtime turn scheduler lock should not be poisoned") = previous;
            return Err(error);
        }
        log_executor_event(
            "runtime work queued turn reordered",
            &[
                ("local_task_id", local_task_id.clone()),
                ("queue_position", target_position.to_string()),
            ],
        );
        Ok(json!({
            "success": true,
            "accepted": true,
            "taskId": local_task_id,
            "runtime": runtime,
            "orderedTaskIds": ordered_task_ids,
        }))
    }

    pub(super) fn resolve_pending_request_user_input_for_stop(&self, local_task_id: &str) {
        let sender = self
            .active_request_user_inputs
            .lock()
            .ok()
            .and_then(|requests| requests.get(local_task_id).cloned())
            .map(|request| request.sender);
        if let Some(sender) = sender {
            let _ = sender.try_send(empty_request_user_input_response());
        }
    }

    pub(super) fn mark_task_running_for_send(
        &self,
        local_task_id: &str,
        thread_id: &str,
        workspace_path: &str,
        request: &ExecutionRequest,
        payload: &Value,
    ) {
        let presentation = user_message_presentation(payload);
        let updated = self.store.update_task(local_task_id, |link| {
            if link.thread_id.as_deref() != Some(thread_id) {
                clear_completed_transcript_messages(&mut link.runtime_handle);
                clear_transcript_snapshot_messages(&mut link.runtime_handle);
            }
            // Keep the current identity thread until the new thread is bound
            // so the conversation can archive its native history.
            let preserve_identity_thread = thread_id.is_empty()
                && request.new_session
                && super::super::conversation_sessions::is_identity_conversation(link);
            if !preserve_identity_thread {
                link.thread_id = (!thread_id.is_empty()).then(|| thread_id.to_owned());
            }
            clear_runtime_handle_messages(link);
            if let Some(presentation) = presentation.clone() {
                append_runtime_handle_user_message_presentation(
                    &mut link.runtime_handle,
                    presentation,
                );
            }
            apply_guidance_correction_presentation(&mut link.runtime_handle, payload);
            link.workspace_path = workspace_path.to_owned();
            link.ephemeral = link.ephemeral || request.ephemeral;
            if request.runtime_project_key.is_some() {
                link.runtime_project_key = request.runtime_project_key.clone();
            }
            if !request.runtime_workspace_roots.is_empty() {
                link.runtime_workspace_roots = request.runtime_workspace_roots.clone();
            }
            if !request.system_prompt.trim().is_empty() {
                link.project_instructions = request.system_prompt.clone();
            }
            let plugin_ids = project_plugin_ids(request);
            if !plugin_ids.is_empty() {
                link.project_plugin_ids = plugin_ids;
            }
            link.updated_at = now_ms();
            set_runtime_handle_model_selection(&mut link.runtime_handle, payload);
            apply_runtime_profile_handle(&mut link.runtime_handle, payload);
            if !super::automatic_turns::is_automatic_input(request) {
                link.interaction_status = None;
            }
        });
        if updated.is_some() {
            return;
        }

        let mut link = RuntimeTaskLink::new_pending(
            local_task_id.to_owned(),
            workspace_path.to_owned(),
            prompt_text(&request.prompt),
        );
        link.thread_id = Some(thread_id.to_owned());
        link.ephemeral = request.ephemeral;
        link.runtime_project_key = request.runtime_project_key.clone();
        link.runtime_workspace_roots = request.runtime_workspace_roots.clone();
        link.project_instructions = request.system_prompt.clone();
        link.project_plugin_ids = project_plugin_ids(request);
        set_runtime_handle_model_selection(&mut link.runtime_handle, payload);
        apply_runtime_profile_handle(&mut link.runtime_handle, payload);
        if let Some(presentation) = presentation {
            append_runtime_handle_user_message_presentation(&mut link.runtime_handle, presentation);
        }
        self.upsert_local_task(link);
    }
}

fn require_codex_task_action(link: &RuntimeTaskLink, action: &str) -> Result<(), AppIpcError> {
    if is_codex_runtime(&link.runtime) {
        Ok(())
    } else {
        Err(AppIpcError::new(
            "unsupported_runtime",
            format!("{action} is unavailable for this conversation's execution tool"),
        ))
    }
}

fn interrupt_codex_thread_id(link: Option<&RuntimeTaskLink>, payload: &Value) -> Option<String> {
    let can_reconcile = match link {
        Some(link) => {
            is_codex_runtime(&link.runtime) && !runtime_task_uses_ephemeral_codex_thread(link)
        }
        None => {
            payload_runtime_is_codex(payload) && !bool_field(payload, "ephemeral").unwrap_or(false)
        }
    };
    if !can_reconcile {
        return None;
    }
    runtime_session_id_from_payload(payload).or_else(|| link.and_then(runtime_session_id_from_link))
}

fn apply_runtime_profile_handle(runtime_handle: &mut Value, payload: &Value) {
    if let (Some(handle), Some(profile)) = (
        runtime_handle.as_object_mut(),
        payload
            .get("runtimeHandle")
            .or_else(|| payload.get("runtime_handle"))
            .and_then(Value::as_object),
    ) {
        for key in [
            "wegentTeam",
            COLLABORATION_MANAGER_CONTEXT_KEY,
            "collaborationDispatchTaskId",
            "collaborationMemberRuntimeProfiles",
            super::project_coordination_execution::IDENTITY_KEY,
        ] {
            if let Some(value) = profile.get(key) {
                handle.insert(key.to_owned(), value.clone());
            }
        }
    }
}

fn detach_collaboration_manager_from_backend_execution(
    manager_request: &mut Value,
    manager_task_id: &str,
) {
    let Some(request) = manager_request.as_object_mut() else {
        return;
    };
    request.insert(
        "taskId".to_owned(),
        Value::String(manager_task_id.to_owned()),
    );
    request.insert(
        "localTaskId".to_owned(),
        Value::String(manager_task_id.to_owned()),
    );
    if let Some(origin) = request.get_mut("origin").and_then(Value::as_object_mut) {
        origin.remove("executionId");
        origin.remove("execution_id");
    }
    let execution_request = if request.contains_key("executionRequest") {
        request.get_mut("executionRequest")
    } else {
        request.get_mut("execution_request")
    };
    if let Some(execution_request) = execution_request.and_then(Value::as_object_mut) {
        let system_prompt = execution_request
            .get("system_prompt")
            .or_else(|| execution_request.get("systemPrompt"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let instructions = crate::task_runtime::PUBLIC_ISSUE_MESSAGE_INSTRUCTIONS;
        if !system_prompt.contains(instructions) {
            let system_prompt = format!("{system_prompt}\n\n{instructions}");
            execution_request.remove("systemPrompt");
            execution_request.insert("system_prompt".to_owned(), Value::String(system_prompt));
        }
        execution_request.insert(
            "task_id".to_owned(),
            Value::String(manager_task_id.to_owned()),
        );
        execution_request.insert(
            "subtask_id".to_owned(),
            Value::String(format!("{manager_task_id}-initial")),
        );
        if let Some(origin) = execution_request
            .get_mut("extra")
            .and_then(Value::as_object_mut)
            .and_then(|extra| extra.get_mut("origin"))
            .and_then(Value::as_object_mut)
        {
            origin.remove("executionId");
            origin.remove("execution_id");
        }
    }
}

fn fork_requested_turn(payload: &Value) -> Result<String, AppIpcError> {
    string_field(payload, "lastTurnId")
        .or_else(|| string_field(payload, "last_turn_id"))
        .ok_or_else(|| AppIpcError::new("bad_request", "lastTurnId is required"))
}

fn fork_recovery_token(payload: &Value) -> Result<Option<&str>, AppIpcError> {
    payload
        .get("forkRecoveryToken")
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| AppIpcError::new("bad_request", "Invalid fork recovery token"))
        })
        .transpose()
}

fn require_fork_source_thread(
    requested_id: Option<&str>,
    known_id: Option<&str>,
) -> Result<(), AppIpcError> {
    if requested_id
        .zip(known_id)
        .is_some_and(|(requested, known)| requested != known)
    {
        return Err(AppIpcError::new(
            "bad_request",
            "Fork source thread has changed",
        ));
    }
    Ok(())
}

fn require_fork_source_session(thread_id: Option<String>) -> Result<String, AppIpcError> {
    thread_id.ok_or_else(|| AppIpcError::new("bad_request", "source task session is not ready"))
}

fn fork_recovery_response(
    source: &RuntimeTaskLink,
    receipt: &ForkReceipt,
    token: &str,
    code: &str,
    error: &str,
) -> Value {
    let mut response = task_action_failure(source, error.to_owned());
    response["code"] = json!(code);
    if let Some(operation_id) = receipt.operation_id() {
        response["forkOperationId"] = json!(operation_id);
    }
    response["forkRecoveryToken"] = json!(token);
    response
}

fn fork_abandoned_response(source: &RuntimeTaskLink, receipt: &ForkReceipt) -> Value {
    fork_operation_failure(
        source,
        receipt,
        "fork_recovery_abandoned",
        "The previous fork attempt was closed without creating a task.",
    )
}

fn fork_turn_not_found() -> Value {
    json!({
        "success": false,
        "accepted": false,
        "error": "fork turn was not found",
        "code": "bad_request",
    })
}

fn resolve_fork_live_turn(source: &RuntimeTaskLink, requested_turn_id: &str) -> Option<String> {
    let resolved = resolve_codex_turn_id(source, requested_turn_id);
    let mut fields = vec![
        ("local_task_id", source.local_task_id.clone()),
        ("requested_turn_id", requested_turn_id.to_owned()),
    ];
    let event = match resolved.as_ref() {
        Some(turn_id) => {
            fields.push(("last_turn_id", turn_id.clone()));
            "runtime task fork turn resolved"
        }
        None => "runtime task fork live turn unavailable",
    };
    log_executor_event(event, &fields);
    resolved
}

fn fork_operation_failure(
    source: &RuntimeTaskLink,
    receipt: &ForkReceipt,
    code: &str,
    error: &str,
) -> Value {
    let mut response = task_action_failure(source, error.to_owned());
    if let Some(operation_id) = receipt.operation_id() {
        response["code"] = json!(code);
        response["forkOperationId"] = json!(operation_id);
    }
    response
}

fn fork_model_required(source: &RuntimeTaskLink, receipt: &ForkReceipt) -> Value {
    fork_operation_failure(
        source,
        receipt,
        "fork_model_required",
        "Fork requires model preparation",
    )
}

fn fork_deleted_response(
    source: &RuntimeTaskLink,
    thread_id: &str,
    receipt: &ForkReceipt,
    device_id: &str,
) -> Result<Value, AppIpcError> {
    let message = format!("Fork {thread_id} was deleted. Start a new fork to continue.");
    let Some(operation_id) = receipt.operation_id() else {
        return Err(AppIpcError::new("fork_recovery_required", message));
    };
    // Keep the receipt until delivery is acknowledged, just as for a
    // committed child. A lost terminal reply must not dispatch another fork.
    let mut response = task_action_failure(source, message);
    response["code"] = json!("fork_child_deleted");
    response["forkOperationId"] = json!(operation_id);
    response["target"] = json!({
        "deviceId": device_id,
        "taskId": thread_id,
        "threadId": thread_id,
        "workspacePath": source.workspace_path,
    });
    Ok(response)
}

fn fork_parent_matches(link: &RuntimeTaskLink, thread_id: &str, turn_id: &str) -> bool {
    link.parent
        .as_ref()
        .is_some_and(|parent| parent["threadId"] == thread_id && parent["lastTurnId"] == turn_id)
}

pub(super) fn forked_task_link(
    source: &RuntimeTaskLink,
    local_task_id: String,
    thread_id: String,
    title: String,
    parent: Value,
) -> RuntimeTaskLink {
    let mut link = RuntimeTaskLink::new_pending_with_runtime(
        local_task_id,
        source.workspace_path.clone(),
        title,
        source.runtime.clone(),
    );
    link.thread_id = Some(thread_id);
    link.parent = Some(parent);
    link.runtime_project_key = source.runtime_project_key.clone();
    link.runtime_workspace_roots = source.runtime_workspace_roots.clone();
    link.managed_worktree_paths = source.managed_worktree_paths.clone();
    link.project_instructions = source.project_instructions.clone();
    link.project_plugin_ids = source.project_plugin_ids.clone();
    if let Some(execution_request) = source
        .runtime_handle
        .get("executionRequest")
        .or_else(|| source.runtime_handle.get("execution_request"))
    {
        link.runtime_handle["executionRequest"] = execution_request.clone();
    }
    if let Some(model_selection) = source
        .runtime_handle
        .get("modelSelection")
        .or_else(|| source.runtime_handle.get("model_selection"))
    {
        link.runtime_handle["modelSelection"] = model_selection.clone();
    }
    link
}

fn project_plugin_ids(request: &ExecutionRequest) -> Vec<String> {
    request
        .extra
        .get("project_plugin_ids")
        .or_else(|| request.extra.get("projectPluginIds"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .collect()
}

fn normalize_friendly_title(value: &str) -> Option<String> {
    let title = value
        .lines()
        .find_map(|line| {
            let trimmed = line
                .trim()
                .trim_matches(|ch| matches!(ch, '"' | '\'' | '“' | '”' | '‘' | '’' | '`'));
            (!trimmed.is_empty()).then_some(trimmed)
        })?
        .chars()
        .take(48)
        .collect::<String>()
        .trim()
        .trim_end_matches(['。', '！', '？', '.', '!', '?'])
        .trim()
        .to_owned();
    (!title.is_empty()).then_some(title)
}

pub(super) fn runtime_model_selection_changed(link: &RuntimeTaskLink, payload: &Value) -> bool {
    let previous = model_selection_identity(
        link.runtime_handle
            .get("modelSelection")
            .or_else(|| link.runtime_handle.get("model_selection")),
    );
    let next = model_selection_identity(
        payload
            .get("modelSelection")
            .or_else(|| payload.get("model_selection")),
    );
    previous.is_some() && next.is_some() && previous != next
}

pub(super) fn runtime_model_provider_changed(link: &RuntimeTaskLink, payload: &Value) -> bool {
    let previous = model_selection_identity(
        link.runtime_handle
            .get("modelSelection")
            .or_else(|| link.runtime_handle.get("model_selection")),
    );
    let next = model_selection_identity(
        payload
            .get("modelSelection")
            .or_else(|| payload.get("model_selection")),
    );
    matches!((previous, next), (Some(previous), Some(next))
        if previous.model_type != next.model_type || previous.provider != next.provider)
}

pub(super) fn mark_runtime_model_switch(
    request: &mut ExecutionRequest,
    link: &RuntimeTaskLink,
    payload: &Value,
) {
    if runtime_model_selection_changed(link, payload) {
        request
            .extra
            .insert("wework_model_switched".to_owned(), Value::Bool(true));
    }
    if runtime_model_provider_changed(link, payload) {
        request.extra.insert(
            "wework_model_provider_switched".to_owned(),
            Value::Bool(true),
        );
    }
}

#[derive(Debug, PartialEq, Eq)]
struct ModelSelectionIdentity {
    model_name: String,
    model_type: Option<String>,
    provider: Option<String>,
}

fn model_selection_identity(selection: Option<&Value>) -> Option<ModelSelectionIdentity> {
    let selection = selection?.as_object()?;
    let model_name = selection
        .get("modelName")
        .or_else(|| selection.get("model_name"))
        .and_then(Value::as_str)?
        .trim();
    if model_name.is_empty() {
        return None;
    }
    let model_type = selection
        .get("modelType")
        .or_else(|| selection.get("model_type"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let provider = selection
        .get("provider")
        .and_then(Value::as_str)
        .or_else(|| {
            let options = selection.get("options")?;
            [
                "runnerModelProvider",
                "runner_model_provider",
                "codexProviderId",
                "codex_provider_id",
            ]
            .into_iter()
            .find_map(|key| options.get(key).and_then(Value::as_str))
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    Some(ModelSelectionIdentity {
        model_name: model_name.to_owned(),
        model_type,
        provider,
    })
}

fn runtime_guidance_failure(
    local_task_id: &str,
    thread_id: &str,
    turn_id: &str,
    error: String,
) -> Value {
    let code = codex_guidance_failure_code(&error);
    log_executor_event(
        "runtime guidance rejected",
        &[
            ("local_task_id", local_task_id.to_owned()),
            ("code", code.to_owned()),
            ("thread_id", thread_id.to_owned()),
            ("turn_id", turn_id.to_owned()),
        ],
    );
    json!({
        "success": false,
        "accepted": false,
        "error": error,
        "code": code,
        "taskId": local_task_id,
        "runtime": "codex",
    })
}

pub(super) fn resolve_codex_turn_id(
    link: &RuntimeTaskLink,
    requested_turn_id: &str,
) -> Option<String> {
    indexed_codex_turn_id(link, requested_turn_id).or_else(|| {
        // Older imported turns may have a provider-specific opaque identifier.
        link.runtime_handle["turnIdsBySubtask"]
            .as_object()?
            .values()
            .any(|id| id.as_str() == Some(requested_turn_id))
            .then(|| requested_turn_id.to_owned())
    })
}

pub(super) fn indexed_codex_turn_id(link: &RuntimeTaskLink, turn_id: &str) -> Option<String> {
    link.runtime_handle["turnIdsBySubtask"][turn_id]
        .as_str()
        .or_else(|| {
            (link.runtime_handle["lastTurnId"].as_str() == Some(turn_id)
                || is_codex_thread_id(turn_id))
            .then_some(turn_id)
        })
        .or_else(|| synthetic_transcript_turn_id_base(turn_id))
        .map(str::to_owned)
}

fn synthetic_transcript_turn_id_base(value: &str) -> Option<&str> {
    let (turn_id, segment) = value.rsplit_once('-')?;
    if segment.parse::<usize>().is_err() || !is_codex_thread_id(turn_id) {
        return None;
    }
    Some(turn_id)
}

fn superseded_turn_identities(link: &RuntimeTaskLink, turn_id: &str) -> Vec<String> {
    let mut identities = vec![turn_id.to_owned()];
    if let Some(native_id) = resolve_codex_turn_id(link, turn_id) {
        if native_id != turn_id {
            identities.push(native_id.clone());
        }
        if let Some(mappings) = link
            .runtime_handle
            .get("turnIdsBySubtask")
            .and_then(Value::as_object)
        {
            identities.extend(
                mappings
                    .iter()
                    .filter(|(alias, native)| {
                        native.as_str() == Some(native_id.as_str()) && alias.as_str() != turn_id
                    })
                    .map(|(alias, _)| alias.clone()),
            );
        }
    }
    identities
}

struct CodexThreadRevertResult {
    thread_path: Option<String>,
    previous_turn_id: Option<String>,
}

fn retain_codex_thread_persistence(
    request: &mut ExecutionRequest,
    link: Option<&RuntimeTaskLink>,
) -> bool {
    request.extra.remove("persist_runtime_thread");
    if let Some(link) = link {
        request.ephemeral |= link.ephemeral;
        if link.ephemeral && !runtime_task_uses_ephemeral_codex_thread(link) {
            request.persist_runtime_thread();
        }
    }
    request.uses_ephemeral_codex_thread()
}

fn prune_reverted_turn_handle(
    runtime_handle: &mut Value,
    turn_id: &str,
    old_client_message_id: Option<&str>,
) {
    let Some(handle) = runtime_handle.as_object_mut() else {
        return;
    };
    if let Some(mappings) = handle
        .get_mut("turnIdsBySubtask")
        .and_then(Value::as_object_mut)
    {
        mappings.retain(|_, value| value.as_str() != Some(turn_id));
    }
    if let Some(presentations) = handle
        .get_mut("userMessagePresentations")
        .and_then(Value::as_array_mut)
    {
        presentations.retain(|presentation| {
            let matches_turn = presentation.get("turnId").and_then(Value::as_str) == Some(turn_id);
            let matches_client = old_client_message_id.is_some_and(|client_user_message_id| {
                presentation
                    .get("clientUserMessageId")
                    .and_then(Value::as_str)
                    == Some(client_user_message_id)
                    || presentation
                        .get("client_user_message_id")
                        .and_then(Value::as_str)
                        == Some(client_user_message_id)
            });
            !matches_turn && !matches_client
        });
    }
    if let Some(turns) = handle
        .get_mut("overloadRecoveryTurnIds")
        .and_then(Value::as_array_mut)
    {
        turns.retain(|value| value.as_str() != Some(turn_id));
    }
    if let Some(turns) = handle
        .get_mut("supersededTranscriptTurnIds")
        .and_then(Value::as_array_mut)
    {
        turns.retain(|value| value.as_str() != Some(turn_id));
    }
}

pub(super) fn retry_source_turn_id(payload: &Value) -> Option<String> {
    string_field(payload, "retrySourceTurnId")
        .or_else(|| string_field(payload, "retry_source_turn_id"))
        .filter(|turn_id| !turn_id.trim().is_empty())
}

fn stand_in_waiting_for_user() -> Value {
    json!({"pending":true,"accepted":false,"code":"stand_in_waiting_for_user"})
}

fn stand_in_guidance_during_interaction(link: &RuntimeTaskLink, owner_input: bool) -> bool {
    // A result turn acts for its originating delegation. Queue a new owner
    // message with its own command identity so it can start independent work.
    let request = &link.runtime_handle["executionRequest"];
    let result_turn = request["standInRoleResultRoot"].is_string()
        || super::stand_in_task_results::is_stand_in_result_command(&request["runtime_command_id"]);
    !(owner_input && result_turn)
        && matches!(
            link.interaction_status.as_deref(),
            None | Some(INTERACTION_WAITING_FOR_USER_INPUT)
        )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::{local::app_ipc::AppIpcError, runtime_work::response::RuntimeTaskLink};

    use super::{
        apply_local_task_failure, context_compaction_outcome, normalize_friendly_title,
        prune_reverted_turn_handle,
    };

    #[test]
    fn open_code_cloud_binding_requires_a_saved_owner_grant_and_preserves_the_task_model() {
        use super::super::acp_turns::{CLOUD_MODEL_KEY, PROTECTED_OPENCODE};
        use crate::runtime_work::stand_in_task_permissions::save_task_permissions;

        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "/workspace".into(),
            "OpenCode".into(),
            "acp",
        );
        task.runtime_handle = json!({
            "providerInstanceId":PROTECTED_OPENCODE,
            "origin":{"type":"stand_in_task","initiatedBy":"stand_in","deviceId":"mac",
                "userId":7,"sourceTaskId":"assistant","askBeforeAct":true},
            "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,
                "sourceTaskId":"assistant","askBeforeAct":true}}
        });
        let permissions = crate::protocol::StandInTaskPermissions::default();
        let reference =
            json!({"name":"first","type":"public","namespace":"default","resource_user_id":0});
        let payload = json!({CLOUD_MODEL_KEY:reference});
        assert_eq!(
            super::super::providers::save_model_binding(&mut task, &payload, None, None)
                .unwrap_err()
                .code,
            "permission_denied",
        );
        assert!(super::super::providers::save_model_binding(
            &mut task,
            &payload,
            Some(permissions),
            None
        )
        .is_err());

        save_task_permissions(&mut task, permissions, uuid::Uuid::new_v4());
        super::super::providers::save_model_binding(&mut task, &payload, Some(permissions), None)
            .unwrap();
        assert_eq!(task.runtime_handle[CLOUD_MODEL_KEY], reference);

        let saved_task = task.clone();
        let newer = json!({CLOUD_MODEL_KEY:{"name":"second","type":"public","namespace":"default","resource_user_id":0}});
        super::super::providers::save_model_binding(
            &mut task,
            &newer,
            Some(permissions),
            Some(&saved_task),
        )
        .unwrap();
        assert_eq!(task.runtime_handle[CLOUD_MODEL_KEY], reference);
    }

    #[tokio::test]
    async fn native_conversation_actions_use_the_stored_runtime() {
        let (handler, root) =
            super::super::tests::isolated_runtime_work_handler("native-action-provider");
        for (runtime, edit_error) in [
            ("acp", "unsupported_runtime"),
            ("claude_code", "bad_request"),
        ] {
            let mut task = RuntimeTaskLink::new_pending_with_runtime(
                runtime.into(),
                "/work".into(),
                "Task".into(),
                runtime,
            );
            task.thread_id = Some("native-session".into());
            handler.store.upsert_task(task);
            let payload = json!({"taskId": runtime, "runtime":"codex", "threadId":"client-thread"});

            for action in [
                handler.compact_task(payload.clone()).await,
                handler.fork_task_at_turn(payload.clone(), false).await,
            ] {
                assert_eq!(action.unwrap_err().code, "unsupported_runtime");
            }
            assert_eq!(
                handler.rollback_task(payload).await.unwrap_err().code,
                edit_error
            );
        }
        assert!(!root.join("codex").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn claude_edit_rejects_a_non_latest_turn_from_the_same_session() {
        let (handler, root) =
            super::super::tests::isolated_runtime_work_handler("claude-edit-source");
        let mut task = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "/work".into(),
            "Task".into(),
            "claude_code",
        );
        task.thread_id = Some("native-session".into());
        task.runtime_handle["executorSession"] = json!({
            "agent":"ClaudeCode",
            "sessionId":"native-session",
            "runtimeTaskId":"task",
            "lastUserInput":{"turnId":"current-turn"},
        });
        handler.store.upsert_task(task);

        let error = handler
            .rollback_task(json!({
                "taskId":"task",
                "runtime":"claude_code",
                "threadId":"native-session",
                "clientUserMessageId":"replacement",
                "retrySourceTurnId":"earlier-turn",
                "executionRequest":{"prompt":"Revise my last message","user_id":0},
            }))
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_turn_revision", "{}", error.message);
        assert!(!root.join("codex").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn interrupt_reconciles_only_codex_thread_ids() {
        let mut task = RuntimeTaskLink::new_pending("task".into(), "/work".into(), "Task".into());
        task.thread_id = Some("native-thread".into());
        let payload = json!({"runtime":"codex", "threadId":"client-thread"});

        assert_eq!(
            super::interrupt_codex_thread_id(Some(&task), &payload).as_deref(),
            Some("client-thread")
        );
        for runtime in ["acp", "claude_code"] {
            task.runtime = runtime.into();
            assert!(super::interrupt_codex_thread_id(Some(&task), &payload).is_none());
        }
        assert!(super::interrupt_codex_thread_id(
            None,
            &json!({
                "runtime":"acp", "threadId":"native-session"
            })
        )
        .is_none());
    }

    #[test]
    fn ordinary_delegation_result_queues_owner_input_for_its_own_turn() {
        let mut link =
            RuntimeTaskLink::new_pending("primary".into(), "/work".into(), "Primary".into());
        link.runtime_handle =
            json!({"executionRequest": {"runtime_command_id": "stand-in-result:abc"}});
        assert!(!super::stand_in_guidance_during_interaction(&link, true));
        assert!(super::stand_in_guidance_during_interaction(&link, false));
        link.runtime_handle["executionRequest"]["runtime_command_id"] = json!("owner-message");
        assert!(super::stand_in_guidance_during_interaction(&link, true));
    }

    #[test]
    fn pruning_a_reverted_turn_removes_its_runtime_handle_bindings() {
        let mut handle = json!({
            "turnIdsBySubtask": {"subtask-old": "turn-old", "subtask-live": "turn-live"},
            "userMessagePresentations": [
                {"clientUserMessageId": "message-old", "turnId": "turn-old"},
                {"clientUserMessageId": "message-live", "turnId": "turn-live"}
            ],
            "overloadRecoveryTurnIds": ["turn-old", "turn-live"],
            "supersededTranscriptTurnIds": ["turn-old", "turn-live"]
        });

        prune_reverted_turn_handle(&mut handle, "turn-old", Some("message-old"));

        assert_eq!(handle["turnIdsBySubtask"]["subtask-live"], "turn-live");
        assert!(handle["turnIdsBySubtask"].get("subtask-old").is_none());
        assert_eq!(
            handle["userMessagePresentations"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            handle["userMessagePresentations"][0]["clientUserMessageId"],
            "message-live"
        );
        assert_eq!(handle["overloadRecoveryTurnIds"], json!(["turn-live"]));
        assert_eq!(handle["supersededTranscriptTurnIds"], json!(["turn-live"]));
    }

    #[test]
    fn rejects_empty_model_title() {
        assert_eq!(normalize_friendly_title(" \n\t "), None);
    }

    #[test]
    fn reads_a_completed_context_compaction_from_the_newest_turn() {
        let thread = json!({
            "turns": [
                {
                    "id": "turn-before",
                    "items": [{"id": "message-1", "type": "agentMessage"}]
                },
                {
                    "id": "turn-compact",
                    "status": "completed",
                    "items": [{"id": "compact-1", "type": "contextCompaction"}]
                }
            ]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            Some(Ok(("turn-compact".to_owned(), "compact-1".to_owned())))
        );
        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-compact")),
            None
        );
    }

    #[test]
    fn reports_a_compaction_turn_that_ended_without_compacting() {
        let thread = json!({
            "turns": [
                {"id": "turn-before", "status": "completed", "items": []},
                {
                    "id": "turn-compact",
                    "status": "failed",
                    "error": {"message": "unexpected status 404 Not Found"},
                    "items": [{"id": "user-1", "type": "userMessage"}]
                }
            ]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            Some(Err(
                "context compaction ended without compacting: unexpected status 404 Not Found"
                    .to_owned()
            ))
        );
    }

    #[test]
    fn waits_while_the_compaction_turn_is_still_running() {
        let thread = json!({
            "turns": [{"id": "turn-compact", "status": "inProgress", "items": []}]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            None
        );
    }

    #[test]
    fn does_not_treat_a_started_compaction_item_as_completion() {
        let thread = json!({
            "turns": [{
                "id": "turn-compact",
                "status": "inProgress",
                "items": [{"id": "compact-1", "type": "contextCompaction"}]
            }]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            None
        );
    }

    #[test]
    fn reports_failure_after_a_compaction_item_started() {
        let thread = json!({
            "turns": [{
                "id": "turn-compact",
                "status": "failed",
                "error": {"message": "provider rejected compaction"},
                "items": [{"id": "compact-1", "type": "contextCompaction"}]
            }]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            Some(Err(
                "context compaction ended without compacting: provider rejected compaction"
                    .to_owned()
            ))
        );
    }

    #[test]
    fn ignores_the_turn_that_predates_compaction() {
        let thread = json!({
            "turns": [{"id": "turn-before", "status": "completed", "items": []}]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            None
        );
        assert_eq!(
            context_compaction_outcome(&thread, None),
            Some(Err(
                "context compaction ended without compacting (completed)".to_owned()
            ))
        );
    }

    #[test]
    fn ignores_older_turns_while_the_compaction_turn_has_not_started() {
        let thread = json!({
            "turns": [
                {"id": "turn-older", "status": "failed", "items": []},
                {"id": "turn-before", "status": "completed", "items": []}
            ]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            None
        );
    }

    #[test]
    fn ignores_an_older_compaction_item_while_the_newest_turn_runs() {
        let thread = json!({
            "turns": [
                {
                    "id": "turn-older",
                    "status": "completed",
                    "items": [{"id": "compact-old", "type": "contextCompaction"}]
                },
                {"id": "turn-compact", "status": "inProgress", "items": []}
            ]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-older")),
            None
        );
    }

    #[test]
    fn reports_the_newest_turn_failure_instead_of_an_older_compaction_item() {
        let thread = json!({
            "turns": [
                {
                    "id": "turn-older",
                    "status": "completed",
                    "items": [{"id": "compact-old", "type": "contextCompaction"}]
                },
                {"id": "turn-compact", "status": "failed", "items": []}
            ]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-older")),
            Some(Err(
                "context compaction ended without compacting (failed)".to_owned()
            ))
        );
    }

    #[test]
    fn keeps_a_compacted_turn_out_of_the_failure_path() {
        let thread = json!({
            "turns": [{
                "id": "turn-compact",
                "status": "completed",
                "items": [{"id": "compact-1", "type": "contextCompaction"}]
            }]
        });

        assert_eq!(
            context_compaction_outcome(&thread, Some("turn-before")),
            Some(Ok(("turn-compact".to_owned(), "compact-1".to_owned())))
        );
    }

    #[test]
    fn failed_runtime_start_keeps_a_diagnosable_task_link() {
        let mut link = RuntimeTaskLink::new_pending(
            "task-1".to_owned(),
            "/workspace/repository".to_owned(),
            "Task".to_owned(),
        );
        link.runtime_handle = json!({"queuePosition": 1});
        let error = AppIpcError::new(
            "worktree_source_changed",
            "Source repository identity changed after planning",
        );

        apply_local_task_failure(&mut link, &error);

        assert!(!link.running);
        assert_eq!(link.status, "failed");
        assert_eq!(link.thread_status, "failed");
        assert_eq!(link.turn_status.as_deref(), Some("failed"));
        assert!(link.completed_at.is_some());
        assert_eq!(
            link.runtime_handle["lastError"],
            "Source repository identity changed after planning"
        );
        assert_eq!(
            link.runtime_handle["lastErrorCode"],
            "worktree_source_changed"
        );
        assert!(link.runtime_handle.get("queuePosition").is_none());
    }
}

fn validate_sync_personal_create(payload: &Value) -> Result<(), AppIpcError> {
    let request = execution_request(payload)
        .ok_or_else(|| AppIpcError::new("bad_request", "executionRequest is required"))?;
    let other_context = [
        "origin",
        "cloudProjectId",
        "cloud_project_id",
        "projectStore",
        "project_store",
        "conversation_context",
        "loop_item_id",
        "loopItemId",
        "task_data",
        "threadId",
        "thread_id",
        "runtimeSessionId",
        "runtime_session_id",
        "workspaceSourceTask",
        "workspace_source_task",
        "sourceTask",
        "source_task",
        "conversationContext",
        "collaborationDispatch",
    ]
    .iter()
    .any(|name| {
        !payload[*name].is_null()
            || request
                .extra
                .get(*name)
                .is_some_and(|value| !value.is_null())
    });
    if other_context
        || request.ephemeral
        || payload["ephemeral"] == true
        || !request.new_session
        || request.stand_in_private_conversation
        || request
            .team_namespace
            .as_deref()
            .is_some_and(|namespace| namespace != "default")
        || request.project_group_execution()
        || request.fork_runtime.is_some()
        || !request.inherited_sessions.is_empty()
        || !request.history.is_empty()
        || side_source_thread(payload)?.is_some()
    {
        return Err(AppIpcError::new(
            "invalid_sync_admission",
            "Only a fresh standalone personal task can enroll in device synchronization",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod scoped_admission_tests {
    use super::*;

    #[test]
    fn scoped_personal_admission_reserves_the_initial_turn_id() {
        let home = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device-1", "/bin/false");
        handler.store = RuntimeWorkStore::open_device(
            home.path().join("index.json"),
            &home.path().join("tasks.sqlite"),
            true,
        );
        let task = RuntimeTaskLink::new_pending("task-1".into(), "/tmp".into(), "Personal".into());
        handler
            .store
            .try_create_scoped_task(task, &"a".repeat(64), "initial")
            .unwrap();
        let mut request = execution_request(&json!({
            "executionRequest": { "subtask_id": "initial" },
        }))
        .unwrap();
        handler
            .ensure_continuation_turn_identity("task-1", &mut request)
            .unwrap();
        let continued_id = request.subtask_id.clone();
        assert_ne!(continued_id, "initial");
        handler
            .ensure_continuation_turn_identity("task-1", &mut request)
            .unwrap();
        assert_eq!(request.subtask_id, continued_id);
        assert!(handler
            .store
            .sync_initial_turn_scope("task-1", &continued_id, false)
            .unwrap()
            .is_none());
    }

    #[test]
    fn scoped_personal_admission_accepts_standalone_and_rejects_inherited_context() {
        let task = json!({
            "taskId":"test-task",
            "executionRequest":{"new_session":true,"team_namespace":"default","history":[]},
        });
        validate_sync_personal_create(&task).unwrap();
        for (field, value) in [
            ("origin", json!({"type":"issue_dispatch"})),
            ("cloudProjectId", json!(42)),
            ("workspaceSourceTask", json!({"taskId":"another-task"})),
            ("threadId", json!("existing-thread")),
            ("ephemeral", json!(true)),
        ] {
            let mut candidate = task.clone();
            candidate[field] = value;
            assert_eq!(
                validate_sync_personal_create(&candidate).unwrap_err().code,
                "invalid_sync_admission",
                "accepted {field}"
            );
        }
        let mut inherited = task;
        inherited["executionRequest"]["inherited_sessions"] = json!([{"session_id":"elsewhere"}]);
        assert_eq!(
            validate_sync_personal_create(&inherited).unwrap_err().code,
            "invalid_sync_admission"
        );
    }
}
