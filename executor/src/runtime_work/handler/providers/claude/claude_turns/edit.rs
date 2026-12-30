// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::turns::{StandInPermissionSource, TurnAdmission};
use super::*;
use crate::protocol::{ClaudeEditBoundary, ClaudeEditFork};
use crate::runtime_work::store::ShellTurnRevision;

#[derive(Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work::handler) struct ClaudeEditIntent {
    source_session: Value,
    pub(in crate::runtime_work::handler) source_turn: String,
    target_session: String,
    user: Value,
    presentation: Option<Value>,
}

fn invalid_edit() -> AppIpcError {
    AppIpcError::new(
        "invalid_turn_revision",
        "The original Claude turn is no longer available to edit",
    )
}

fn edit_accepted(handler: &RuntimeWorkRpcHandler, task: &str) -> Value {
    json!({"success":true,"accepted":true,"deviceId":handler.device_id,
        "taskId":task,"runtime":"claude_code"})
}

impl RuntimeTaskLink {
    pub(in crate::runtime_work::handler) fn claude_edit_turn_id(&self) -> Option<&str> {
        let session = &self.runtime_handle["executorSession"];
        if self.ephemeral
            || self.has_platform_history()
            || session["runtimeTaskId"] != self.local_task_id.as_str()
            || session["agent"] != "ClaudeCode"
        {
            return None;
        }
        session["lastUserInput"]["turnId"]
            .as_str()
            .filter(|turn| !turn.trim().is_empty())
    }
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn schedule_claude_edit(
        &self,
        link: &RuntimeTaskLink,
        mut request: ExecutionRequest,
        payload: &Value,
        source_turn: String,
    ) -> Result<Value, AppIpcError> {
        let task = &link.local_task_id;
        let client_message =
            string_field(payload, "clientUserMessageId").ok_or_else(invalid_edit)?;
        request.task_id = task.clone();
        request.subtask_id = format!("edit:{client_message}");
        request.extra.remove("resource_event_keys");
        if let Some(input) = request.extra.get_mut("runtime_command_input") {
            input["action"] = json!("claude_edit");
            input["sourceTurnId"] = json!(&source_turn);
            if let Some(input) = input.as_object_mut() {
                input.remove("resourceEventKeys");
            }
        }
        let mut turn = SpawnTurnRequest::new(task.clone(), "claude_code".into(), request);
        if self.backend_connection_snapshot()?.is_some() {
            self.verify_runtime_user(&json!({"userId":turn.request.extra.get("user_id")}))
                .await?;
        }
        match self.existing_command(&turn) {
            Ok(Some(_)) => return Ok(edit_accepted(self, task)),
            Ok(None) => {}
            Err(error) if error.code == "command_recovery_required" => {
                if self.reconcile_shell_command(&turn).await? {
                    return Ok(edit_accepted(self, task));
                }
                return Err(error);
            }
            Err(error) => return Err(error),
        }
        if self.is_busy_local_task(task) {
            return Err(AppIpcError::new(
                "runtime_busy",
                "Claude edit was not accepted",
            ));
        }

        if link.claude_edit_turn_id() != Some(source_turn.as_str()) {
            return Err(invalid_edit());
        }
        restore_claude_launch_settings(&mut turn.request, link, ClaudeContinuation::Edit)?;
        let mut user =
            cached_user_message(task, &turn.request, payload).ok_or_else(invalid_edit)?;
        user["turnId"] = json!(turn.request.subtask_id);
        let presentation = user_message_presentation(payload).map(|mut presentation| {
            presentation["turnId"] = json!(turn.request.subtask_id);
            presentation
        });
        let intent = ClaudeEditIntent {
            source_session: link.runtime_handle["executorSession"].clone(),
            source_turn,
            target_session: uuid::Uuid::new_v4().to_string(),
            user,
            presentation,
        };
        turn.claude_edit = Some(intent);
        if !self
            .schedule_turn(
                turn,
                TurnAdmission::Normal,
                StandInPermissionSource::SavedTask,
            )
            .await?
        {
            return Err(AppIpcError::new(
                "runtime_busy",
                "Claude edit was not accepted",
            ));
        }
        Ok(edit_accepted(self, task))
    }

    pub(super) fn prepare_claude_edit_request(
        &self,
        task: &str,
        request: &mut ExecutionRequest,
        intent: &ClaudeEditIntent,
    ) -> Result<(), String> {
        let session = &intent.source_session;
        let input = &session["lastUserInput"];
        let bound_source = session["sessionId"]
            .as_str()
            .ok_or_else(|| invalid_edit().message)?;
        if request.bound_claude_session_id.as_deref() != Some(bound_source)
            || request.stand_in_task_permissions.is_some()
            || self.store.read_task(task, |link| {
                link.runtime_handle["executorSession"] == *session
            }) != Some(true)
        {
            return Err(invalid_edit().message);
        }
        let boundary = if let Some(parent) = input["parentId"].as_str() {
            ClaudeEditBoundary::After {
                parent_id: parent.to_owned(),
            }
        } else if input.get("parentId").is_some_and(Value::is_null) {
            ClaudeEditBoundary::First {
                user_offset: input["userOffset"]
                    .as_u64()
                    .ok_or_else(|| invalid_edit().message)?,
                journal_end: input["journalEnd"]
                    .as_u64()
                    .ok_or_else(|| invalid_edit().message)?,
            }
        } else {
            return Err(invalid_edit().message);
        };
        request.claude_input_id = Some(uuid::Uuid::new_v4().to_string());
        request.claude_edit = Some(ClaudeEditFork {
            target_session_id: intent.target_session.clone(),
            replaced_user_id: string_field(input, "userId")
                .ok_or_else(|| invalid_edit().message)?,
            boundary,
        });
        Ok(())
    }

    pub(super) async fn finish_claude_edit(
        &self,
        sink: &ShellRuntimeEventSink,
        builder: &ResponsesEventBuilder,
        intent: ClaudeEditIntent,
        request: &ExecutionRequest,
        outcome: ExecutionOutcome,
        completion: &ScheduledTurnGuard,
    ) -> bool {
        let task = &sink.local_task_id;
        let blocks = sink.finish_transcript();
        let journal = sink
            .transcript
            .lock()
            .ok()
            .and_then(|mut transcript| transcript.native_journal.take())
            .filter(|journal| journal.session_id == intent.target_session);
        let timestamp = now_ms();
        let committed = if let (ExecutionOutcome::Completed { .. }, Some(journal)) =
            (&outcome, journal)
        {
            if let Some(input) = journal
                .input
                .filter(|input| request.claude_input_id.as_deref() == Some(input.user_id.as_str()))
            {
                let mut session =
                    crate::agent_session::observed_claude_session(request, &journal.session_id);
                session["runtimeTaskId"] = json!(task);
                session["journalProject"] = json!(journal.project);
                session["lastUserInput"] = json!({
                    "turnId":request.subtask_id,"userId":input.user_id,"parentId":input.parent_id,
                    "userOffset":input.user_offset,"journalEnd":input.journal_end,
                });
                let reply = TurnSettlement::from_outcome(Ok(&outcome))
                    .unwrap()
                    .assistant_message(task, request, blocks, timestamp);
                let active = self
                    .active_local_executions
                    .lock()
                    .expect("active local execution map lock should not be poisoned");
                let write = active.get(task).and_then(|control| {
                    if control.execution_id != sink.execution_id || control.stop_requested {
                        return None;
                    }
                    Some(
                        self.store.record_shell_turn_revision(
                            task,
                            ShellTurnRevision {
                                source_turn_id: &intent.source_turn,
                                source_session_id: intent.source_session["sessionId"]
                                    .as_str()
                                    .unwrap_or_default(),
                                replacement_turn_id: &request.subtask_id,
                                replacement_session: session,
                                user: intent.user,
                                reply,
                                presentation: intent.presentation,
                                timestamp,
                            },
                        ),
                    )
                });
                match write {
                    Some(Ok(Some(()))) => Ok(true),
                    Some(Ok(None)) => Ok(false),
                    Some(Err(error)) => Err(error),
                    None => Ok(false),
                }
            } else {
                Ok(false)
            }
        } else {
            Ok(false)
        };
        let succeeded = matches!(&committed, Ok(true));
        let event = match committed {
            Ok(true) => {
                // The revision commit has already refreshed the loaded task. Notify
                // live viewers before the terminal event triggers a history read.
                let segment = self.store.read_loaded_task(task, |link| {
                    if link.runtime_handle["executorSession"]["sessionId"] == intent.target_session
                    {
                        link.active_segment_id.clone()
                    } else {
                        None
                    }
                });
                if let Some(Some(segment)) = segment {
                    self.emit_handoff_segment_updated(task, &segment);
                }
                completion.settle(command_journal::CommandState::from_execution(&outcome));
                crate::runner::result_event(builder, outcome)
            }
            Ok(false) => {
                let failure = match outcome {
                    ExecutionOutcome::Failed { .. } | ExecutionOutcome::Cancelled { .. } => outcome,
                    _ => ExecutionOutcome::Failed {
                        message: invalid_edit().message,
                    },
                };
                completion.settle(command_journal::CommandState::from_execution(&failure));
                Some(edit_failure_event(builder, failure))
            }
            Err(error) => {
                log_executor_event(
                    "Claude edit could not be committed",
                    &[("task_id", task.clone()), ("error", error.to_string())],
                );
                Some(edit_failure_event(builder, ExecutionOutcome::Failed {
                    message: "The edited reply could not be saved. The original turn is still available.".into(),
                }))
            }
        };
        if let Some(event) = event {
            let _ = sink.send(event).await;
        }
        self.finish_local_shell_task(task, sink.execution_id, "done", Default::default());
        succeeded
    }
}

fn edit_failure_event(builder: &ResponsesEventBuilder, outcome: ExecutionOutcome) -> EventEnvelope {
    let error = match outcome {
        ExecutionOutcome::Cancelled { message } => return builder.response_cancelled(&message),
        ExecutionOutcome::Failed { message } => message,
        _ => invalid_edit().message,
    };
    let info = wegent_protocol::chat_errors::error_info(None, Some(&error));
    builder.envelope(
        "response.failed",
        json!({
            "error":{"message":error,"code":info["code"]},"error_info":info,
        }),
    )
}
