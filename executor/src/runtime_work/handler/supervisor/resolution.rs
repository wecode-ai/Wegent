// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn stale() -> AppIpcError {
    AppIpcError::new(
        "stale_suggestion",
        "This suggestion belongs to a previous turn or supervisor configuration",
    )
}

pub(super) fn request_id(task: &RuntimeTaskLink) -> Option<&str> {
    task.runtime_handle
        .pointer("/executionRequest/subtask_id")
        .and_then(Value::as_str)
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
        let id = self.supervisor_task(&payload)?.local_task_id;
        let suggestion_id = string_field(&payload, "suggestionId")
            .or_else(|| string_field(&payload, "suggestion_id"))
            .ok_or_else(|| AppIpcError::new("bad_request", "suggestionId is required"))?;
        let status = string_field(&payload, "status").unwrap_or_else(|| "dismissed".to_owned());
        if !matches!(status.as_str(), "accepted" | "dismissed") {
            return Err(AppIpcError::new(
                "bad_request",
                "Invalid supervisor suggestion status",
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
        let send = status == "accepted" && payload["send"] == true;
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
            let receipt = match self
                .send_accepted_suggestion(&current, &suggestion, &client)
                .await
            {
                Ok(receipt) => receipt,
                Err(error) => {
                    // Only a definitive rejection permits another attempt. Transport failures may follow dispatch.
                    if matches!(
                        error.code.as_str(),
                        "stale_suggestion"
                            | "bad_request"
                            | "permission_denied"
                            | "task_busy"
                            | "user_input_pending"
                            | "task_archived"
                            | "model_unavailable"
                            | "RUNNER_MODEL_UNAVAILABLE"
                            | "codex_not_installed"
                    ) {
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
            item.status = status.clone();
            item.resolved_at = Some(now_ms());
            item.accepted_receipt = receipt.clone();
        })?;
        self.emit_supervisor_updated(&id);
        let saved = self.store.get_task_summary(&id).ok_or_else(stale)?;
        let mut response = supervisor_response(&saved);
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
    ) -> Result<Value, AppIpcError> {
        let mut send_receipt = if is_codex_runtime(&current.runtime)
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
            let request = supervisor_correction_request(
                base_request,
                &current.local_task_id,
                current,
                &suggestion.message,
                uuid::Uuid::new_v4().to_string(),
            );
            // Already holding `task_send_gate`: call inner send path directly to avoid self-deadlock.
            let mut payload = json!({
                "runtime": current.runtime,
                "taskId": current.local_task_id,
                "message": suggestion.message,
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
            send_receipt = self
                .send_message_with_activity_checks(
                    payload,
                    crate::runtime_work::handler::tasks::MessageSendContext::default(),
                )
                .await?;
        }

        Ok(send_receipt)
    }
}

fn storage_error(error: std::io::Error) -> AppIpcError {
    AppIpcError::new("task_write_failed", error.to_string())
}
