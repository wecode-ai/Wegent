// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::tasks::MessageSendContext;

pub(super) enum CorrectionSlot {
    Pending,
    Reserved(u32),
}

// A transport error can follow successful delivery. An unscoped steer can
// also reach Codex before its presentation is saved.
pub(super) fn rejected_before_delivery(code: &str, runtime: &str, scoped: bool) -> bool {
    (code == "transcript_write_failed" && (scoped || matches!(runtime, "claude_code" | "acp")))
        || matches!(
            code,
            "stale_suggestion"
                | "bad_request"
                | "permission_denied"
                | "task_busy"
                | "user_input_pending"
                | "task_archived"
                | "model_unavailable"
                | "RUNNER_MODEL_UNAVAILABLE"
                | "codex_not_installed"
        )
}

impl RuntimeWorkRpcHandler {
    // A reviewed completion must always have either a durable pending card or
    // a reserved automatic send. A later history failure cannot release a send.
    pub(super) fn prepare_correction(
        &self,
        evaluated: &RuntimeTaskLink,
        snapshot_at: i64,
        content_hash: String,
        evaluation: &SupervisorEvaluation,
        source_turn_id: Option<&str>,
        defer_to_owner: bool,
    ) -> Result<Option<CorrectionSlot>, String> {
        let Some(expected) = evaluated.supervisor.as_ref() else {
            return Ok(None);
        };
        let mut slot = None;
        let saved = self
            .store
            .update_task_metadata_when(
                &evaluated.local_task_id,
                |task| {
                    matching_supervisor_ref(task, evaluated)
                        && task.supervisor.as_ref().is_some_and(|s| {
                            s.consecutive_auto_corrections == expected.consecutive_auto_corrections
                        })
                },
                |task| {
                    slot = None;
                    if !apply_supervisor_evaluation(
                        task,
                        evaluated,
                        snapshot_at,
                        content_hash.clone(),
                        Some(false),
                    ) {
                        return;
                    }
                    let current = task.supervisor.as_mut().expect("checked supervisor");
                    let limit = current
                        .max_auto_corrections_per_user_turn
                        .clamp(MIN_AUTO_CORRECTIONS, MAX_AUTO_CORRECTIONS);
                    slot = Some(
                        if current.mode == "auto"
                            && !defer_to_owner
                            && current.consecutive_auto_corrections < limit
                        {
                            current.consecutive_auto_corrections += 1;
                            CorrectionSlot::Reserved(current.consecutive_auto_corrections)
                        } else {
                            if current.mode == "auto" {
                                current.completion_failures = None;
                                current.resume_auto_on_user_send = true;
                                current.mode = "suggest".to_owned();
                                current.last_error =
                                    (!defer_to_owner).then(|| circuit_breaker_notice(limit));
                            }
                            append_supervisor_suggestion(
                                task,
                                evaluated,
                                evaluation,
                                source_turn_id,
                                false,
                            );
                            CorrectionSlot::Pending
                        },
                    );
                },
            )
            .map_err(|_| "Could not save the supervisor correction".to_owned())?;
        Ok(saved.and(slot))
    }

    pub(super) fn release_rejected_correction(
        &self,
        evaluated: &RuntimeTaskLink,
        snapshot_at: i64,
        slot: u32,
    ) -> Result<(), String> {
        self.store
            .update_task_metadata_when(
                &evaluated.local_task_id,
                |task| {
                    matching_supervisor_ref(task, evaluated)
                        && task.supervisor.as_ref().is_some_and(|s| {
                            s.last_evaluated_at == Some(snapshot_at)
                                && s.consecutive_auto_corrections == slot
                        })
                },
                |task| {
                    let current = task.supervisor.as_mut().expect("checked supervisor");
                    current.consecutive_auto_corrections -= 1;
                },
            )
            .map_err(|_| "Could not release a rejected automatic correction".to_owned())?;
        Ok(())
    }
}

fn stale() -> AppIpcError {
    AppIpcError::new(
        "stale_suggestion",
        "This suggestion belongs to a previous turn or supervisor configuration",
    )
}

pub(super) fn request_id(task: &RuntimeTaskLink) -> Option<&str> {
    // Shell prompts can be visible before launch. A Codex steer instead supersedes pending
    // suggestions in place, so their request binding must still track the native request.
    task.supervisor
        .as_ref()
        .filter(|_| !is_codex_runtime(&task.runtime))
        .and_then(|state| state.input_id.as_deref())
        .or_else(|| {
            task.runtime_handle
                .pointer("/executionRequest/subtask_id")
                .and_then(Value::as_str)
        })
}

fn matches_turn(task: &RuntimeTaskLink, suggestion: &RuntimeSupervisorSuggestion) -> bool {
    use crate::runtime_work::lifecycle::NativeExecutionPhase;
    if is_codex_runtime(&task.runtime) {
        if let Some(state) = &task.execution_state {
            match state.phase {
                NativeExecutionPhase::Idle => {}
                NativeExecutionPhase::Running
                    if state.turn_id.is_some() && state.turn_id == suggestion.target_turn_id => {}
                _ => return false,
            }
        }
    }
    suggestion.target_request_id.as_deref() == request_id(task)
        && suggestion.segment_id == task.active_segment_id
        && suggestion.config_revision.unwrap_or(0) == task.supervisor_config_revision
        && suggestion.target_turn_id.as_deref() == task.runtime_handle["lastTurnId"].as_str()
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn resolve_task_supervisor(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        self.resolve_supervisor_action(payload, None).await
    }

    pub(in crate::runtime_work::handler) async fn resolve_supervisor_action(
        &self,
        payload: Value,
        scoped_send: Option<MessageSendContext>,
    ) -> Result<Value, AppIpcError> {
        let id = self.supervisor_task(&payload)?.local_task_id;
        let suggestion_id = string_field(&payload, "suggestionId")
            .or_else(|| string_field(&payload, "suggestion_id"))
            .ok_or_else(|| AppIpcError::new("bad_request", "suggestionId is required"))?;
        // Status-only executors reject this distinct operation before resolving the suggestion.
        let (status, send) = match string_field(&payload, "status").as_deref() {
            Some("accept_and_send") => ("accepted", true),
            Some("accepted") => ("accepted", payload["send"] == true),
            Some("dismissed") | None => ("dismissed", false),
            _ => {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Invalid supervisor suggestion status",
                ))
            }
        };
        if scoped_send.is_some() && !send {
            return Err(AppIpcError::new(
                "bad_request",
                "Expected a supervisor send",
            ));
        }
        let gate = self.task_send_gate(&id);
        let _guard = gate.lock().await;
        let (current, mut suggestion, live) = self
            .store
            .read_indexed_task(&id, |task, index| {
                let item = task
                    .supervisor
                    .as_ref()?
                    .suggestions
                    .iter()
                    .find(|item| item.id == suggestion_id)?;
                (task.status != "archived").then(|| {
                    (
                        task.indexed_overview(index),
                        item.clone(),
                        matches_turn(task, item),
                    )
                })
            })
            .flatten()
            .ok_or_else(|| AppIpcError::new("not_found", "Supervisor suggestion was not found"))?;
        if suggestion.status == "superseded" {
            return Err(stale());
        }
        if suggestion.status != "pending" {
            if suggestion.status != status || (send && suggestion.accepted_receipt.is_none()) {
                return Err(AppIpcError::new(
                    "invalid_state",
                    "Suggestion already resolved",
                ));
            }
            let mut response = supervisor_response(&current);
            response["replayed"] = json!(true);
            if let Some(receipt) = suggestion.accepted_receipt {
                response["sendReceipt"] = receipt;
            }
            return Ok(response);
        }
        // A persisted reservation always wins over a competing dismissal, even after restart.
        let replayed = suggestion.accepted_client_message_id.is_some();
        let receipt = if let Some(client) = suggestion.accepted_client_message_id.as_deref() {
            if !send {
                return Err(AppIpcError::new(
                    "invalid_state",
                    "Suggestion delivery is pending confirmation",
                ));
            }
            Some(self.recover_suggestion_receipt(
                &id,
                client,
                suggestion.target_turn_id.as_deref(),
            )?)
        } else if send {
            if !live {
                return Err(stale());
            }
            let client = string_field(&payload, "clientUserMessageId")
                .or_else(|| string_field(&payload, "client_user_message_id"))
                .unwrap_or_else(|| format!("supervisor-accept-{suggestion_id}"));
            if self
                .store
                .has_user_message_presentation(&id, &client)
                .map_err(storage_error)?
                || self
                    .command_journal
                    .lock()
                    .map_err(|_| {
                        AppIpcError::new("task_read_failed", "Command journal is unavailable")
                    })?
                    .contains_key(&command_journal::key(&id, &client))
            {
                return Err(AppIpcError::new(
                    "idempotency_conflict",
                    "Suggestion message ID is already in use",
                ));
            }
            self.save_suggestion(&id, &suggestion, true, |item| {
                item.accepted_client_message_id = Some(client.clone())
            })?;
            suggestion.accepted_client_message_id = Some(client.clone());
            let scoped = scoped_send.is_some();
            let receipt = match self
                .send_accepted_suggestion(&current, &suggestion, &client, scoped_send)
                .await
            {
                Ok(receipt) => receipt,
                Err(error) => {
                    if rejected_before_delivery(&error.code, &current.runtime, scoped) {
                        self.save_suggestion(&id, &suggestion, false, |item| {
                            item.accepted_client_message_id = None
                        })?;
                    }
                    return Err(error);
                }
            };
            if receipt["accepted"] != true {
                self.save_suggestion(&id, &suggestion, false, |item| {
                    item.accepted_client_message_id = None
                })?;
                return Err(AppIpcError::new(
                    "send_not_accepted",
                    "Could not dispatch accepted supervisor suggestion",
                ));
            }
            Some(receipt)
        } else {
            if status == "accepted" && !live {
                return Err(stale());
            }
            None
        };
        self.save_suggestion(&id, &suggestion, status == "accepted" && !send, |item| {
            item.status = status.to_owned();
            item.resolved_at = Some(now_ms());
            item.accepted_receipt = receipt.clone();
        })?;
        let saved = self.store.task_overview(&id).ok_or_else(stale)?;
        let mut response = supervisor_response(&saved);
        self.emit_supervisor_snapshot(&id, saved);
        if let Some(receipt) = receipt {
            response["sendReceipt"] = receipt;
        }
        if replayed {
            response["replayed"] = json!(true);
        }
        Ok(response)
    }

    fn save_suggestion(
        &self,
        id: &str,
        expected: &RuntimeSupervisorSuggestion,
        require_live: bool,
        update: impl Fn(&mut RuntimeSupervisorSuggestion),
    ) -> Result<(), AppIpcError> {
        self.store
            .update_task_metadata_when(
                id,
                |task| {
                    task.status != "archived"
                        && (!require_live || matches_turn(task, expected))
                        && task.supervisor.as_ref().is_some_and(|sup| {
                            sup.suggestions.iter().any(|item| {
                                item.id == expected.id
                                    && item.status == "pending"
                                    && item.accepted_client_message_id
                                        == expected.accepted_client_message_id
                            })
                        })
                },
                |task| {
                    let item = task
                        .supervisor
                        .as_mut()
                        .and_then(|sup| {
                            sup.suggestions
                                .iter_mut()
                                .find(|item| item.id == expected.id)
                        })
                        .expect("checked supervisor suggestion");
                    update(item);
                    task.updated_at = now_ms();
                },
            )
            .map_err(storage_error)?
            .ok_or_else(stale)
    }

    fn recover_suggestion_receipt(
        &self,
        task: &str,
        client: &str,
        target_turn: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        if let Some(command) = self
            .command_journal
            .lock()
            .map_err(|_| AppIpcError::new("task_read_failed", "Command journal is unavailable"))?
            .get(&command_journal::key(task, client))
        {
            command.require_confirmed_delivery()?;
            return Ok(command.receipt());
        }
        // Ordinary presentations can precede dispatch. Only a native steer receipt
        // for the reserved turn proves the guidance was delivered.
        if let Some(turn) = target_turn {
            if self
                .store
                .has_confirmed_guidance(task, client, turn)
                .map_err(storage_error)?
            {
                return Ok(
                    json!({"success":true,"accepted":true,"taskId":task,"turnId":turn,"runtime":"codex","guidanceId":client,"guidance_id":client}),
                );
            }
        }
        Err(AppIpcError::new("command_recovery_required","Suggestion delivery could not be confirmed. Check the conversation before sending again."))
    }

    async fn send_accepted_suggestion(
        &self,
        current: &RuntimeTaskLink,
        suggestion: &RuntimeSupervisorSuggestion,
        client_msg_id: &str,
        scoped_send: Option<MessageSendContext>,
    ) -> Result<Value, AppIpcError> {
        // Native steering cannot carry an account proof. Queue an approved
        // personal message as a separate turn even during native cleanup.
        let mut send_receipt = if scoped_send.is_none()
            && is_codex_runtime(&current.runtime)
            && self.is_active_local_task(&current.local_task_id)
        {
            let turn = suggestion.target_turn_id.as_deref().ok_or_else(stale)?;
            self.deliver_guidance(
                json!({
                    "taskId": current.local_task_id,
                    "message": suggestion.message,
                    "clientGuidanceId": client_msg_id,
                    "source": supervisor_message_source(),
                }),
                None,
                false,
                false,
                None,
                Some(turn),
            )
            .await?
        } else {
            json!({ "accepted": false, "fallback": true })
        };
        if send_receipt["code"] == "guidance_failed" {
            // The native turn may have received the steer even if the transport failed.
            return Err(AppIpcError::new(
                "command_recovery_required",
                "Could not confirm supervisor guidance delivery",
            ));
        }
        if send_receipt["accepted"] != true {
            if send_receipt["fallback"] != true && send_receipt["code"] != "no_active_turn" {
                return Ok(send_receipt);
            }
            let base_request = self
                .store
                .read_task(&current.local_task_id, |task| {
                    matches_turn(task, suggestion).then(|| runtime_event_request_from_link(task))
                })
                .flatten()
                .ok_or_else(stale)?;
            send_receipt = self
                .send_supervisor_followup(
                    base_request,
                    current,
                    &suggestion.message,
                    client_msg_id,
                    scoped_send,
                )
                .await?;
        }
        Ok(send_receipt)
    }

    // Both automatic and accepted personal corrections use the normal continuation
    // so the queued input carries its own proof without becoming a manual user send.
    pub(super) async fn send_supervisor_followup(
        &self,
        base_request: ExecutionRequest,
        current: &RuntimeTaskLink,
        message: &str,
        client_msg_id: &str,
        scoped_send: Option<MessageSendContext>,
    ) -> Result<Value, AppIpcError> {
        let request = supervisor_correction_request(
            base_request,
            &current.local_task_id,
            current,
            message,
            uuid::Uuid::new_v4().to_string(),
        );
        let mut payload = json!({
            "runtime": current.runtime,
            "taskId": current.local_task_id,
            "message": message,
            "source": supervisor_message_source(),
            "clientUserMessageId": client_msg_id,
            "queueIfBusy": true,
            "executionRequest": request,
        });
        if request
            .extra
            .get("user_id")
            .and_then(Value::as_i64)
            .is_some_and(|id| id >= 0)
        {
            payload["commandId"] = json!(client_msg_id);
        }
        // The caller already holds the task's send gate.
        self.send_message_with_activity_checks(payload, scoped_send.unwrap_or_default())
            .await
    }
}

fn storage_error(error: std::io::Error) -> AppIpcError {
    AppIpcError::new("task_write_failed", error.to_string())
}
