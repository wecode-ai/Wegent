// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

const CODEX_CONTINUATION: &str = "portableCodexContinuation";
use crate::runtime_work::native_transcript::{
    export_segment, prepare_workspace_paths, remove_restored_transcript,
    stage_restore_segments_after, ExportRequest, NativeRestoreTarget, RestoreSegment,
    RestoredTranscript, WorkspaceSnapshot, SUPERSEDED_TRANSCRIPT_RESTORES,
};
use crate::runtime_work::store::{NativeRestoreBinding, PortableFeedCursor};

use super::super::conversation_sessions::HISTORY_PRUNED_THROUGH;

const CLOUD_TRANSCRIPT_HANDLE_KEY: &str = "cloudTranscript";
const UNSUPPORTED_SCOPED_SNAPSHOT: &str = "unsupported_scoped_snapshot";

// The original proof predates handoffs and has no thread ID. It belongs only
// to the opening segment, even if a later Codex thread reuses its turn ID.
fn initial_codex_turn(link: &RuntimeTaskLink) -> &Value {
    if link.active_segment_id.is_some() {
        return &Value::Null;
    }
    &link.runtime_handle["portableInitialCodexTurn"]
}

pub(super) fn codex_portable_candidate_input(request: &ExecutionRequest) -> Option<String> {
    request
        .prompt
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .filter(|_| request.history.is_empty() && request.inherited_sessions.is_empty())
        .filter(|_| {
            ["additionalContext", "additional_context", "attachments"]
                .into_iter()
                .all(|key| {
                    request.extra.get(key).is_none_or(|value| {
                        value.is_null()
                            || value.as_object().is_some_and(|obj| {
                                obj.is_empty()
                                    || ((key == "additionalContext"
                                        || key == "additional_context")
                                        && obj.keys().all(|k| {
                                            k == crate::runtime_work::api_context::PORTABLE_HANDOFF_CONTEXT_KEY
                                        }))
                            })
                            || value.as_array().is_some_and(Vec::is_empty)
                    })
                })
        })
        .map(str::to_owned)
}

pub(super) fn require_sync_account_scope(payload: &Value) -> Result<&str, AppIpcError> {
    payload["accountScope"]
        .as_str()
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or_else(|| {
            AppIpcError::new(
                "bad_request",
                "A valid synchronization account scope is required",
            )
        })
}

impl RuntimeWorkRpcHandler {
    pub(super) fn set_portable_scope(&self, next: Option<&str>) -> Option<String> {
        let mut current = self.portable_scope.lock().ok()?;
        if current.as_ref().map(|(scope, _)| scope.as_str()) != next {
            *current = next.map(|scope| (scope.to_owned(), uuid::Uuid::new_v4().to_string()));
        }
        current.as_ref().map(|(_, generation)| generation.clone())
    }

    pub(super) fn update_portable_scope(&self, payload: Value) -> Result<Value, AppIpcError> {
        let scope = match payload.get("accountScope") {
            Some(Value::Null) => None,
            _ => Some(require_sync_account_scope(&payload)?),
        };
        self.set_portable_scope(scope);
        Ok(json!({"accepted": true}))
    }

    pub(super) fn verified_portable_scope(&self) -> Option<(String, String)> {
        use sha2::{Digest, Sha256};
        let backend = self.backend_connection_snapshot().ok().flatten()?;
        let owner = backend.authenticated_user_id?;
        let api = format!("{}/api", backend.backend_url.trim_end_matches('/'));
        let identity = serde_json::to_vec(&json!(["wework-sync-account-v1", api, owner])).ok()?;
        let connected_scope = format!("{:x}", Sha256::digest(identity));
        let current = self.portable_scope.lock().ok()?;
        current
            .as_ref()
            .filter(|(scope, _)| scope == &connected_scope)
            .cloned()
    }

    pub(super) fn deliver_portable_shell_input(
        &self,
        task: &str,
        turn: &str,
        session: Option<&str>,
    ) -> std::io::Result<bool> {
        use sha2::{Digest, Sha256};
        let backend = self.backend_connection_snapshot().ok().flatten();
        let connected_scope = backend.as_ref().and_then(|backend| {
            let owner = backend.authenticated_user_id?;
            let api = format!("{}/api", backend.backend_url.trim_end_matches('/'));
            let identity =
                serde_json::to_vec(&json!(["wework-sync-account-v1", api, owner])).ok()?;
            Some(format!("{:x}", Sha256::digest(identity)))
        });
        let current = self
            .portable_scope
            .lock()
            .map_err(|_| std::io::Error::other("Portable account state unavailable"))?;
        let proof = current
            .as_ref()
            .filter(|(scope, _)| Some(scope) == connected_scope.as_ref())
            .map(|(scope, generation)| (scope.as_str(), generation.as_str()));
        if current.is_some() && proof.is_none() {
            log_executor_event(
                "portable input account verification unavailable",
                &[
                    ("task_id", task.to_owned()),
                    (
                        "authenticated_owner_present",
                        backend
                            .as_ref()
                            .is_some_and(|connection| connection.authenticated_user_id.is_some())
                            .to_string(),
                    ),
                    (
                        "connected_scope_present",
                        connected_scope.is_some().to_string(),
                    ),
                ],
            );
        }
        self.store
            .deliver_portable_continuation(task, turn, session, proof)
    }

    pub(super) async fn prepare_codex_turn_input_delivery(
        &self,
        task: &str,
        request: &mut ExecutionRequest,
        native_thread: Option<&str>,
        candidate_text: Option<String>,
    ) -> Result<Option<crate::agents::CodexInputDelivery>, String> {
        let candidate_present = candidate_text.is_some();
        let has_other_context =
            crate::runtime_work::api_context::has_context_beyond_current_session(request);
        let has_connection_context = match native_thread {
            Some(thread) => {
                self.append_connection_event_context(task, thread, request)
                    .await
            }
            None => false,
        };
        let text = candidate_text.filter(|_| !has_other_context && !has_connection_context);
        if self
            .store
            .sync_enrollment(task)
            .map_err(|_| "Could not verify Codex synchronization enrollment".to_owned())?
            .is_none()
        {
            return Ok(None);
        }
        let handler = self.clone();
        let task = task.to_owned();
        let turn = request.subtask_id.clone();
        let handoff_first_turn =
            request.extra.get(super::handoff::HANDOFF_FIRST_TURN_EXTRA) == Some(&Value::Bool(true));
        Ok(Some(Box::new(move |thread, delivered| {
            let matching = delivered.filter(|input| Some(*input) == text.as_deref());
            log_executor_event(
                "codex portable input authorization",
                &[
                    ("task_id", task.clone()),
                    ("candidate_present", candidate_present.to_string()),
                    ("extra_context", has_other_context.to_string()),
                    ("connection_context", has_connection_context.to_string()),
                    ("native_text_present", delivered.is_some().to_string()),
                    ("matching_text", matching.is_some().to_string()),
                ],
            );
            handler
                .record_codex_portable_input(&task, &turn, thread, matching, handoff_first_turn)
                .map_err(|_| "Could not verify Codex input provenance".to_owned())
        })))
    }

    fn record_codex_portable_input(
        &self,
        task: &str,
        turn: &str,
        thread: &str,
        text: Option<&str>,
        handoff_first_turn: bool,
    ) -> std::io::Result<()> {
        if let Some(text) = text {
            self.store
                .bind_initial_portable_session(task, turn, thread)?;
            // On handoff Turn 1, lineage binding is deferred until Turn 1 completes
            // (`binding_state = 'pending_first_turn'`), so pass `session = None` to
            // `deliver_continuation` (matching Claude Code and ACP handoff Turn 1).
            let delivery_session = (!handoff_first_turn).then_some(thread);
            let recorded = self.deliver_portable_shell_input(task, turn, delivery_session)?;
            log_executor_event(
                "codex portable input delivery",
                &[
                    ("task_id", task.to_owned()),
                    ("accepted", recorded.to_string()),
                ],
            );
            if recorded {
                self.store
                    .record_shell_message(
                        task,
                        turn,
                        Some(json!({
                            "id": format!("user-{turn}"),
                            "role": "user",
                            "status": "done",
                            "turnId": turn,
                            "content": text,
                            "createdAt": now_ms(),
                        })),
                        None,
                        |link| {
                            link.runtime_handle[CODEX_CONTINUATION] =
                                json!({"requestTurnId": turn, "threadId": thread});
                        },
                    )
                    .ok_or_else(|| std::io::Error::other("Could not save Codex input"))?;
            }
        } else {
            self.store
                .deliver_portable_continuation(task, turn, None, None)?;
        }
        Ok(())
    }

    // Codex guidance and approvals enter through native paths without scoped proof.
    pub(super) fn invalidate_portable_codex_provenance(
        &self,
        task: &str,
        native_turn: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let id = self
            .store
            .read_task(task, |link| {
                let initial = initial_codex_turn(link);
                let bound = initial["nativeTurnId"].as_str();
                initial["requestTurnId"]
                    .as_str()
                    .filter(|_| {
                        native_turn.is_none_or(|turn| bound.is_none_or(|bound| bound == turn))
                    })
                    .map(str::to_owned)
            })
            .flatten();
        // Empty turn IDs match no authorized continuation and invalidate its lineage.
        // Preserve the initial receipt after settlement while preventing later exports.
        if self.has_sync_enrollment(task)? {
            for turn in [id.as_deref(), Some("")].into_iter().flatten() {
                self.store
                    .record_shell_approval_scope(task, turn, None)
                    .map_err(|_| {
                        AppIpcError::new(
                            "transcript_write_failed",
                            "Could not verify native input provenance",
                        )
                    })?;
            }
        }
        Ok(())
    }

    pub(super) fn persist_portable_codex_completion(
        &self,
        link: &RuntimeTaskLink,
        native_turn: &str,
        result: &crate::agents::CodexAppServerTurn,
    ) {
        use super::super::store::PortableTurnStatus;
        use crate::agents::CodexResponseValueOrigin;
        let initial = initial_codex_turn(link);
        let process_fallback = matches!(
            result.response_value_origin,
            CodexResponseValueOrigin::Unphased | CodexResponseValueOrigin::ProcessFallback
        );
        let matching_thread = link.thread_id.as_deref() == Some(result.thread_id.as_str());
        if initial.is_object() {
            log_executor_event(
                "codex portable terminal provenance",
                &[
                    ("process_fallback", process_fallback.to_string()),
                    ("matching_thread", matching_thread.to_string()),
                    (
                        "initial_native_turn_present",
                        initial["nativeTurnId"].is_string().to_string(),
                    ),
                    (
                        "matching_initial_turn",
                        (initial["nativeTurnId"] == native_turn).to_string(),
                    ),
                ],
            );
        }
        if process_fallback || !matching_thread {
            return;
        }
        let continuation = &link.runtime_handle[CODEX_CONTINUATION];
        let turn = if initial["nativeTurnId"] == native_turn {
            initial["requestTurnId"].as_str().filter(|turn| {
                matches!(
                    self.store
                        .sync_initial_turn_scope(&link.local_task_id, turn, true),
                    Ok(Some(_))
                )
            })
        } else if continuation["nativeTurnId"] == native_turn
            && continuation["threadId"] == result.thread_id.as_str()
        {
            continuation["requestTurnId"].as_str()
        } else {
            None
        };
        if initial.is_object() {
            log_executor_event(
                "codex portable terminal eligibility",
                &[
                    ("turn_verified", turn.is_some().to_string()),
                    (
                        "completed",
                        matches!(result.outcome, ExecutionOutcome::Completed { .. }).to_string(),
                    ),
                ],
            );
        }
        let Some(turn) = turn else {
            return;
        };
        let ExecutionOutcome::Completed { content } = &result.outcome else {
            return;
        };
        let operation = if link.active_segment_id.is_some() {
            format!("codex-assistant-{}", json!([result.thread_id, native_turn]))
        } else {
            format!("assistant-{native_turn}")
        };
        let timestamp = link.updated_at.max(now_ms());
        let persisted = self.store.record_shell_outcome_if(
            &link.local_task_id,
            turn,
            json!({
                "id": operation,
                "role": "assistant",
                "status": "done",
                "turnId": native_turn,
                "content": content,
                "createdAt": timestamp,
            }),
            timestamp,
            Some(PortableTurnStatus::Completed),
            None,
            |current| {
                current.active_segment_id == link.active_segment_id
                    && current.thread_id == link.thread_id
                    && (current.active_segment_id.is_none()
                        || current.runtime_handle[CODEX_CONTINUATION] == *continuation)
            },
            |_| {},
        );
        if let Err(error) = &persisted {
            log_executor_event(
                "codex portable completion write failed",
                &[("error", error.to_string())],
            );
        }
        if initial.is_object() {
            log_executor_event(
                "codex portable terminal storage",
                &[("persisted", matches!(persisted, Ok(Some(()))).to_string())],
            );
        }
    }

    pub(super) fn read_scoped_portable_feed(&self, payload: Value) -> Result<Value, AppIpcError> {
        let scope = require_sync_account_scope(&payload)?;
        let read_error = |_| {
            AppIpcError::new(
                "transcript_read_failed",
                "Could not read the synchronized history feed",
            )
        };
        if let Some(value) = payload.get("receiptId") {
            let receipt = value
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 100)
                .ok_or_else(|| AppIpcError::new("bad_request", "Invalid history receipt ID"))?;
            if payload["checkOnly"] == true {
                let exists = self
                    .store
                    .has_portable_feed_receipt(scope, receipt)
                    .map_err(read_error)?;
                return Ok(json!(exists));
            }
            let turn = self
                .store
                .read_portable_feed_turn(scope, receipt)
                .map_err(read_error)?;
            return serde_json::to_value(turn).map_err(|_| {
                AppIpcError::new(
                    "transcript_read_failed",
                    "Could not encode the history turn",
                )
            });
        }
        let cursor =
            serde_json::from_value::<Option<PortableFeedCursor>>(payload["cursor"].clone())
                .map_err(|_| AppIpcError::new("bad_request", "Invalid history feed cursor"))?;
        let page = self
            .store
            .portable_feed_page(scope, cursor.as_ref())
            .map_err(read_error)?;
        serde_json::to_value(page).map_err(|_| {
            AppIpcError::new(
                "transcript_read_failed",
                "Could not encode the history feed",
            )
        })
    }

    pub(super) fn transcript_enrollment(&self, payload: Value) -> Result<Value, AppIpcError> {
        let task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let scope = if payload.get("turnId").is_some() {
            let turn_id = string_field(&payload, "turnId").ok_or_else(|| {
                AppIpcError::new("bad_request", "turnId must be a nonempty string")
            })?;
            self.store.sync_initial_turn_scope(&task_id, &turn_id, true)
        } else {
            self.store.sync_enrollment(&task_id)
        };
        let scope = scope.map_err(|_| {
            AppIpcError::new(
                "transcript_read_failed",
                "Could not read the synchronization enrollment",
            )
        })?;
        Ok(json!({"accountScope": scope}))
    }

    fn has_sync_enrollment(&self, task_id: &str) -> Result<bool, AppIpcError> {
        self.store
            .sync_enrollment(task_id)
            .map(|scope| scope.is_some())
            .map_err(|_| {
                AppIpcError::new(
                    "transcript_read_failed",
                    "Could not read the synchronization enrollment",
                )
            })
    }

    fn has_snapshot_account_scope(&self, task_id: &str) -> Result<bool, AppIpcError> {
        let task_id = self.canonical_local_task_id(task_id);
        if self.has_sync_enrollment(&task_id)? {
            return Ok(true);
        }
        self.store
            .native_restore_by_task(&task_id)
            .map(|binding| binding.is_some())
            .map_err(|_| {
                AppIpcError::new(
                    "transcript_read_failed",
                    "Could not read the native restore account binding",
                )
            })
    }

    fn require_unscoped_native_snapshot(&self, task_id: &str) -> Result<(), AppIpcError> {
        if self.has_snapshot_account_scope(task_id)? {
            return Err(AppIpcError::new(
                UNSUPPORTED_SCOPED_SNAPSHOT,
                "Legacy native snapshots cannot verify the account scope of each turn",
            ));
        }
        Ok(())
    }

    pub(super) fn portable_transcript_turn(&self, payload: Value) -> Result<Value, AppIpcError> {
        let task_id = runtime_task_id(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "taskId is required"))?;
        let turn_id = string_field(&payload, "turnId")
            .ok_or_else(|| AppIpcError::new("bad_request", "turnId is required"))?;
        self.store
            .portable_turn(&task_id, &turn_id)
            .map_err(|_| {
                AppIpcError::new("transcript_read_failed", "Could not read the portable turn")
            })?
            .ok_or_else(|| AppIpcError::new("task_missing", "Runtime task is unavailable"))
    }

    pub(super) fn transcript_sync_status(&self, payload: Value) -> Result<Value, AppIpcError> {
        let transcript_id = required_transcript_id(&payload)?;
        let task_id = local_task_id(&payload, &transcript_id);
        if payload.get("accountScope").is_some() || self.has_snapshot_account_scope(&task_id)? {
            return Ok(status(
                &task_id,
                &transcript_id,
                false,
                0,
                UNSUPPORTED_SCOPED_SNAPSHOT,
            ));
        }
        let Some(link) = self.local_task_link(&task_id) else {
            return Ok(status(
                &task_id,
                &transcript_id,
                true,
                0,
                "restore_required",
            ));
        };
        if !is_codex_runtime(&link.runtime) {
            return Ok(status(
                &task_id,
                &transcript_id,
                false,
                imported_through(&link),
                "unsupported_runtime",
            ));
        }
        if !transcript_matches(&link, &transcript_id) {
            return Ok(status(
                &task_id,
                &transcript_id,
                false,
                imported_through(&link),
                "different_branch",
            ));
        }
        if link.thread_id.is_none() {
            return Ok(status(
                &task_id,
                &transcript_id,
                true,
                0,
                "restore_required",
            ));
        }
        if self.is_busy_local_task(&task_id) {
            return Ok(status(
                &task_id,
                &transcript_id,
                false,
                imported_through(&link),
                "task_running",
            ));
        }
        Ok(status(
            &task_id,
            &transcript_id,
            true,
            imported_through(&link),
            "ready",
        ))
    }

    pub(super) async fn export_transcript_segment(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let transcript_id = required_transcript_id(&payload)?;
        let task_id = self.canonical_local_task_id(&local_task_id(&payload, &transcript_id));
        self.require_unscoped_native_snapshot(&task_id)?;
        let link = self
            .local_task_link(&task_id)
            .ok_or_else(|| AppIpcError::new("task_missing", "runtime task is unavailable"))?;
        if !is_codex_runtime(&link.runtime) {
            return Err(AppIpcError::new(
                "unsupported_runtime",
                "native transcript synchronization requires Codex",
            ));
        }
        if self.is_busy_local_task(&task_id) {
            return Err(AppIpcError::new(
                "task_running",
                "cannot snapshot a running Codex task",
            ));
        }
        let thread_id = link
            .thread_id
            .clone()
            .ok_or_else(|| AppIpcError::new("thread_missing", "Codex thread is unavailable"))?;
        if payload["nativeThreadId"]
            .as_str()
            .is_some_and(|expected| expected != thread_id)
        {
            return Err(AppIpcError::new(
                "transcript_turn_missing",
                "The queued turn belongs to a previous execution segment",
            ));
        }
        let native_thread_id = thread_id.clone();
        let history_pruned_through = link.runtime_handle[HISTORY_PRUNED_THROUGH].as_i64();
        let home =
            crate::agents::instance_home::request_home(&runtime_event_request_from_link(&link));
        let target = match home {
            Some(home) => NativeRestoreTarget::for_named_home(home)
                .map_err(|error| AppIpcError::new("transcript_export_failed", error))?,
            None => NativeRestoreTarget::legacy(),
        };
        let sequence = required_u64(&payload, "sequence")?;
        let base_sequence = alias_u64(&payload, "baseSequence", "base_sequence")?;
        let snapshot = payload
            .get("snapshot")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || requires_snapshot(&link);
        let encryption_key = string_field(&payload, "encryptionKey")
            .or_else(|| string_field(&payload, "encryption_key"))
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "transcript encryptionKey is required")
            })?;
        let workspace_path = Path::new(&link.workspace_path).to_path_buf();
        let workspace_paths = if workspace_path.is_dir() {
            prepare_workspace_paths(&workspace_path)
                .await
                .map_err(|error| AppIpcError::new("transcript_export_failed", error))?
        } else {
            None
        };
        let workspace_snapshot =
            self.worktrees
                .snapshot_source_for(&workspace_path)
                .map(|snapshot| WorkspaceSnapshot {
                    git_common_dir: snapshot.git_common_dir,
                    reference: snapshot.reference,
                });
        let request = ExportRequest {
            transcript_id,
            task_id,
            title: link.title.clone(),
            workspace_path,
            workspace_paths,
            workspace_snapshot,
            thread_id,
            sequence,
            base_sequence,
            rollout_start: if snapshot {
                0
            } else {
                synchronized_rollout_bytes(&link)
            },
            snapshot,
            encryption_key,
            history_pruned_through,
        };
        let exported = tokio::task::spawn_blocking(move || export_segment(request, &target))
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "transcript_export_failed",
                    format!("native transcript export worker failed: {error}"),
                )
            })?
            .map_err(|error| AppIpcError::new("transcript_export_failed", error))?;
        Ok(json!({
            "success": true,
            "path": exported.path,
            "sha256": exported.sha256,
            "sizeBytes": exported.size_bytes,
            "format": exported.format,
            "rolloutEnd": exported.rollout_end,
            "nativeThreadId": native_thread_id,
            "historyPrunedThrough": history_pruned_through,
        }))
    }

    pub(super) async fn restore_transcript_segments(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let transcript_id = required_transcript_id(&payload)?;
        let task_id = self.canonical_local_task_id(&local_task_id(&payload, &transcript_id));
        if payload.get("accountScope").is_some() {
            return Err(AppIpcError::new(
                UNSUPPORTED_SCOPED_SNAPSHOT,
                "Native restore cannot commit the current synchronization account scope",
            ));
        }
        let gate = self.task_send_gate(&task_id);
        let _guard = gate.lock().await;
        self.require_unscoped_native_snapshot(&task_id)?;
        let segments = serde_json::from_value::<Vec<RestoreSegment>>(
            payload
                .get("segments")
                .cloned()
                .ok_or_else(|| AppIpcError::new("bad_request", "segments is required"))?,
        )
        .map_err(|error| AppIpcError::new("bad_request", error.to_string()))?;
        let encryption_key = string_field(&payload, "encryptionKey")
            .or_else(|| string_field(&payload, "encryption_key"))
            .ok_or_else(|| {
                AppIpcError::new("bad_request", "transcript encryptionKey is required")
            })?;
        let previous = self.local_task_link(&task_id);
        if let Some(link) = previous.as_ref() {
            if !is_codex_runtime(&link.runtime) || !transcript_matches(link, &transcript_id) {
                return Ok(status(
                    &task_id,
                    &transcript_id,
                    false,
                    imported_through(link),
                    "different_branch",
                ));
            }
            let requested = segments
                .iter()
                .map(|segment| segment.sequence)
                .max()
                .unwrap_or_default();
            if link.thread_id.is_some() && imported_through(link) >= requested {
                if let Some(pending) = link.runtime_handle[SUPERSEDED_TRANSCRIPT_RESTORES]
                    .as_object()
                    .filter(|pending| !pending.is_empty())
                    .cloned()
                {
                    let store = self.store.clone();
                    let task = task_id.clone();
                    run_restore_step(move || {
                        cleanup_superseded_restores(&store, &task, &pending);
                        Ok(())
                    })
                    .await?;
                }
                return Ok(status(
                    &task_id,
                    &transcript_id,
                    true,
                    imported_through(link),
                    "already_bound",
                ));
            }
            if self.is_busy_local_task(&task_id) {
                return Ok(status(
                    &task_id,
                    &transcript_id,
                    false,
                    imported_through(link),
                    "task_running",
                ));
            }
            if link.thread_id.is_some()
                && Path::new(&link.workspace_path).parent()
                    != Some(crate::runtime_work::restored_workspaces::root().as_path())
            {
                return Err(AppIpcError::new(
                    "transcript_restore_failed",
                    "refusing to replace a transcript outside the managed restore directory",
                ));
            }
        }
        let restore_transcript_id = transcript_id.clone();
        let minimum_history_watermark = previous
            .as_ref()
            .and_then(|link| link.runtime_handle[HISTORY_PRUNED_THROUGH].as_i64());
        let staged = run_restore_step(move || {
            stage_restore_segments_after(
                &restore_transcript_id,
                &segments,
                &encryption_key,
                minimum_history_watermark,
            )
        })
        .await?;
        self.require_unscoped_native_snapshot(&task_id)?;
        let revision = |link: Option<&RuntimeTaskLink>| {
            link.map(|link| (link.snapshot_revision.clone(), link.thread_id.clone()))
        };
        if revision(self.local_task_link(&task_id).as_ref()) != revision(previous.as_ref()) {
            return Err(AppIpcError::new(
                "transcript_restore_failed",
                "The local task changed during transcript restore",
            ));
        }
        let installed = run_restore_step(move || staged.install()).await?;
        self.require_unscoped_native_snapshot(&task_id)?;
        if revision(self.local_task_link(&task_id).as_ref()) != revision(previous.as_ref()) {
            return Err(AppIpcError::new(
                "transcript_restore_failed",
                "The local task changed during transcript restore",
            ));
        }
        let mut link = restored_task_link(&task_id, &transcript_id, installed.transcript());
        let mut pending = previous
            .as_ref()
            .and_then(|link| {
                link.runtime_handle[SUPERSEDED_TRANSCRIPT_RESTORES]
                    .as_object()
                    .cloned()
            })
            .unwrap_or_default();
        if let Some((workspace, thread)) = previous.as_ref().and_then(|link| {
            link.thread_id
                .as_ref()
                .map(|thread| (&link.workspace_path, thread))
        }) {
            pending.insert(thread.clone(), json!(workspace));
        }
        if !pending.is_empty() {
            link.runtime_handle[SUPERSEDED_TRANSCRIPT_RESTORES] = Value::Object(pending.clone());
        }
        let link = self
            .store
            .commit_native_restore(link, previous.as_ref())
            .map_err(|error| {
                AppIpcError::new(
                    "transcript_restore_failed",
                    format!("Could not save restored task: {error}"),
                )
            })?;
        let restored = installed.commit();
        self.project_runtime_link_status(&link);
        if !pending.is_empty() {
            let store = self.store.clone();
            let task = task_id.clone();
            run_restore_step(move || {
                cleanup_superseded_restores(&store, &task, &pending);
                Ok(())
            })
            .await?;
        }
        emit_runtime_work_changed(&self.event_tx, &self.device_id, &task_id);
        Ok(json!({
            "success": true,
            "available": true,
            "taskId": task_id,
            "transcriptId": transcript_id,
            "threadId": restored.thread_id,
            "workspacePath": restored.workspace_path,
            "importedThrough": restored.sequence,
            "reason": "restored",
        }))
    }

    pub(super) fn acknowledge_transcript_turn(&self, payload: Value) -> Result<Value, AppIpcError> {
        let transcript_id = required_transcript_id(&payload)?;
        let task_id = local_task_id(&payload, &transcript_id);
        self.require_unscoped_native_snapshot(&task_id)?;
        let sequence = required_u64(&payload, "sequence")?;
        let rollout_end = alias_u64(&payload, "rolloutEnd", "rollout_end")?;
        let parent_id = string_field(&payload, "parentTranscriptId")
            .or_else(|| string_field(&payload, "parent_transcript_id"));
        let is_current_generation = |link: &RuntimeTaskLink| {
            payload["nativeThreadId"].as_str().is_none_or(|id| {
                link.thread_id.as_deref() == Some(id)
                    && payload["historyPrunedThrough"].as_i64()
                        == link.runtime_handle[HISTORY_PRUNED_THROUGH].as_i64()
            })
        };
        let can_rekey = |link: &RuntimeTaskLink| {
            is_current_generation(link)
                && task_id != transcript_id
                && parent_id.as_deref() == cloud_transcript_id(link).as_deref()
        };
        let should_rekey = self.store.read_task(&task_id, can_rekey).unwrap_or(false);
        let update = |link: &mut RuntimeTaskLink| {
            if !is_current_generation(link) {
                return;
            }
            let current_id = cloud_transcript_id(link);
            if current_id.as_deref() == Some(transcript_id.as_str())
                || current_id.is_none()
                || parent_id.as_deref() == current_id.as_deref()
            {
                set_cloud_transcript(link, &transcript_id, sequence, rollout_end, false);
                link.updated_at = now_ms();
            }
        };
        let updated = if should_rekey {
            self.store
                .rekey_task_when(&task_id, &transcript_id, can_rekey, update)
        } else {
            self.store.update_task(&task_id, update)
        };
        let Some(link) = updated else {
            return Ok(status(&task_id, &transcript_id, false, 0, "task_missing"));
        };
        if should_rekey {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &task_id);
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &transcript_id);
        }
        Ok(status(
            &link.local_task_id,
            &transcript_id,
            transcript_matches(&link, &transcript_id),
            imported_through(&link),
            "acknowledged",
        ))
    }
}

/// Derive both the lookup key and the native home from trusted ownership and revision.
/// Each installed revision uses a different home so rollback cannot overwrite the old one.
fn scoped_native_task_id(scope: &str, transcript_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"wework-scoped-native-v1\0");
    hash.update(scope.as_bytes());
    hash.update(b"\0");
    hash.update(transcript_id.as_bytes());
    format!("restored-{:x}", hash.finalize())
}

pub(super) fn scoped_native_home(scope: &str, transcript_id: &str, sequence: u64) -> PathBuf {
    crate::agents::executor_home()
        .join("scoped-native-restores")
        .join(scoped_native_task_id(scope, transcript_id))
        .join(sequence.to_string())
}

fn create_scoped_native_home(home: &Path) -> Result<(), String> {
    let root = home
        .parent()
        .and_then(Path::parent)
        .ok_or("Invalid restore target")?;
    let account_task = home.parent().ok_or("Invalid restore target")?;
    for directory in [root, account_task, home] {
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.to_string()),
        }
        let metadata = std::fs::symlink_metadata(directory).map_err(|error| error.to_string())?;
        if !metadata.is_dir() {
            return Err("Scoped native restore target must be a directory".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err("Scoped native restore target must be private".into());
            }
        }
    }
    Ok(())
}

impl RuntimeWorkRpcHandler {
    fn require_native_restore_scope(
        &self,
        scope: &str,
        generation: &str,
    ) -> Result<std::sync::MutexGuard<'_, Option<(String, String)>>, AppIpcError> {
        let unavailable =
            || AppIpcError::new("sync_account_changed", "Wework sync account changed");
        let current = self.portable_scope.lock().map_err(|_| unavailable())?;
        if !current
            .as_ref()
            .is_some_and(|(account, epoch)| account == scope && epoch == generation)
        {
            return Err(unavailable());
        }
        Ok(current)
    }

    /// Internal desktop-owner operation. The IPC reader must supply the generation bound
    /// to the authenticated frame, never a value supplied by the caller.
    pub(super) async fn restore_account_native_transcript(
        &self,
        payload: Value,
        generation: &str,
    ) -> Result<NativeRestoreBinding, AppIpcError> {
        let scope = require_sync_account_scope(&payload)?;
        drop(self.require_native_restore_scope(scope, generation)?);
        let transcript_id = required_transcript_id(&payload)?;
        if transcript_id.is_empty()
            || transcript_id.len() > 100
            || matches!(transcript_id.as_str(), "." | "..")
            || transcript_id
                .chars()
                .any(|ch| ch.is_control() || ch == '/' || ch == '\\')
        {
            return Err(AppIpcError::new(
                "bad_request",
                "Invalid native transcript ID",
            ));
        }
        let task_id = scoped_native_task_id(scope, &transcript_id);
        let sequence = required_u64(&payload, "sequence")?;
        let gate = self.task_send_gate(&task_id);
        let guard = gate.lock_owned().await;
        drop(self.require_native_restore_scope(scope, generation)?);
        let binding = self.store.native_restore_by_task(&task_id).map_err(|_| {
            AppIpcError::new(
                "transcript_read_failed",
                "Could not read native restore ownership",
            )
        })?;
        let previous = self.local_task_link(&task_id);
        if let Some(binding) = &binding {
            if binding.account_scope != scope
                || binding.transcript_id != transcript_id
                || previous.as_ref().and_then(|task| task.thread_id.as_ref())
                    != Some(&binding.thread_id)
            {
                return Err(AppIpcError::new(
                    "transcript_restore_failed",
                    "Conflicting native restore ownership",
                ));
            }
            if binding.sequence == sequence {
                let _proof = self.require_native_restore_scope(scope, generation)?;
                return Ok(binding.clone());
            }
            if binding.sequence > sequence || self.is_busy_local_task(&task_id) {
                return Err(AppIpcError::new(
                    "transcript_restore_failed",
                    "The native task is newer or running",
                ));
            }
        } else if previous.is_some() {
            return Err(AppIpcError::new(
                "transcript_restore_failed",
                "Conflicting native restore task",
            ));
        }
        let segments: Vec<RestoreSegment> =
            serde_json::from_value(payload.get("segments").cloned().unwrap_or(Value::Null))
                .map_err(|_| AppIpcError::new("bad_request", "Invalid native restore segments"))?;
        if sequence == 0
            || segments.len() > 65
            || !segments.first().is_some_and(|segment| {
                segment.sequence > 0 && segment.format == "codex-snapshot.v1.tgz.aes256gcm"
            })
            || !segments
                .last()
                .is_some_and(|segment| segment.sequence == sequence)
            || segments.windows(2).any(|pair| {
                pair[0].sequence.checked_add(1) != Some(pair[1].sequence)
                    || pair[1].format != "codex-delta.v1.tgz.aes256gcm"
            })
        {
            return Err(AppIpcError::new(
                "bad_request",
                "Invalid native restore sequence",
            ));
        }
        let key = string_field(&payload, "encryptionKey").ok_or_else(|| {
            AppIpcError::new("bad_request", "Missing native restore encryption key")
        })?;
        let source = transcript_id.clone();
        let minimum_history_watermark = previous
            .as_ref()
            .and_then(|link| link.runtime_handle[HISTORY_PRUNED_THROUGH].as_i64());
        let staged = run_restore_step(move || {
            stage_restore_segments_after(&source, &segments, &key, minimum_history_watermark)
        })
        .await?;
        drop(self.require_native_restore_scope(scope, generation)?);
        let home = scoped_native_home(scope, &transcript_id, sequence);
        let prepare_home = home.clone();
        run_restore_step(move || create_scoped_native_home(&prepare_home)).await?;
        self.codex_app_server
            .initialize_unregistered_home(home.clone())
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "transcript_restore_failed",
                    "Could not initialize native restore home",
                )
            })?;
        drop(self.require_native_restore_scope(scope, generation)?);
        let install = run_restore_install(guard, move || {
            staged.install_in(NativeRestoreTarget::for_named_home(home)?)
        })
        .await?;
        self.store.refresh_index_from_disk_if_changed();
        let proof = self.require_native_restore_scope(scope, generation)?;
        let restored = install.installed.transcript();
        let next = NativeRestoreBinding {
            task_id: task_id.clone(),
            thread_id: restored.thread_id.clone(),
            transcript_id: transcript_id.clone(),
            account_scope: scope.to_owned(),
            sequence: restored.sequence,
        };
        let link = restored_task_link(&task_id, &transcript_id, restored);
        self.store
            .commit_scoped_native_restore(link, previous.as_ref(), &next)
            .map_err(|_| {
                AppIpcError::new(
                    "transcript_restore_failed",
                    "Could not commit native restore",
                )
            })?;
        install.installed.commit();
        drop(proof);
        if let (Some(binding), Some(previous)) = (binding, previous) {
            let _ = run_restore_step(move || {
                NativeRestoreTarget::for_named_home(scoped_native_home(
                    &binding.account_scope,
                    &binding.transcript_id,
                    binding.sequence,
                ))?
                .remove(Path::new(&previous.workspace_path), &binding.thread_id)
            })
            .await;
        }
        drop(self.require_native_restore_scope(scope, generation)?);
        Ok(next)
    }
}

#[cfg(test)]
#[path = "scoped_native_restore_tests.rs"]
mod scoped_native_restore_tests;

#[cfg(test)]
#[path = "transcript_sync_handoff_tests.rs"]
mod handoff_tests;

struct NativeRestoreInstall<T> {
    // Roll back the installed data before releasing the task gate if the requester disconnects.
    installed: T,
    _guard: super::collection::TaskSendGuard,
}

async fn run_restore_install<T: Send + 'static>(
    guard: super::collection::TaskSendGuard,
    install: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<NativeRestoreInstall<T>, AppIpcError> {
    run_restore_step(move || {
        Ok(NativeRestoreInstall {
            installed: install()?,
            _guard: guard,
        })
    })
    .await
}

async fn run_restore_step<T: Send + 'static>(
    step: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, AppIpcError> {
    tokio::task::spawn_blocking(step)
        .await
        .map_err(|error| {
            AppIpcError::new(
                "transcript_restore_failed",
                format!("native transcript restore worker failed: {error}"),
            )
        })?
        .map_err(|error| AppIpcError::new("transcript_restore_failed", error))
}

fn cleanup_superseded_restores(
    store: &RuntimeWorkStore,
    task: &str,
    pending: &serde_json::Map<String, Value>,
) {
    let mut completed = BTreeMap::new();
    for (thread, workspace) in pending {
        let Some(path) = workspace.as_str() else {
            continue;
        };
        let owns_cleanup = |link: &RuntimeTaskLink| {
            link.thread_id.as_deref() != Some(thread.as_str())
                && link.runtime_handle[SUPERSEDED_TRANSCRIPT_RESTORES][thread] == *workspace
        };
        if store.read_task(task, owns_cleanup) != Some(true) {
            continue;
        }
        let error = match remove_restored_transcript(Path::new(path), thread) {
            Ok(true) => {
                completed.insert(thread.as_str(), workspace);
                continue;
            }
            Ok(false) => "Superseded transcript is outside the managed restore directory".into(),
            Err(error) => error,
        };
        log_executor_event(
            "superseded transcript cleanup failed",
            &[
                ("task_id", task.to_owned()),
                ("thread_id", thread.clone()),
                ("error", error),
            ],
        );
    }
    if completed.is_empty() {
        return;
    }
    let result = store.try_update_task_when(
        task,
        |link| {
            completed.iter().any(|(thread, path)| {
                link.runtime_handle[SUPERSEDED_TRANSCRIPT_RESTORES][*thread] == **path
            })
        },
        |link| {
            if let Some(pending) =
                link.runtime_handle[SUPERSEDED_TRANSCRIPT_RESTORES].as_object_mut()
            {
                pending.retain(|thread, path| {
                    completed
                        .get(thread.as_str())
                        .is_none_or(|done| *done != path)
                });
            }
        },
    );
    if let Err(error) = result {
        log_executor_event(
            "superseded transcript cleanup acknowledgement failed",
            &[("task_id", task.to_owned()), ("error", error.to_string())],
        );
    }
}

fn restored_task_link(
    task_id: &str,
    transcript_id: &str,
    restored: &RestoredTranscript,
) -> RuntimeTaskLink {
    let mut link = RuntimeTaskLink::new_pending(
        task_id.to_owned(),
        restored.workspace_path.to_string_lossy().into_owned(),
        restored.title.clone(),
    );
    link.thread_id = Some(restored.thread_id.clone());
    if let Some(watermark) = restored.history_pruned_through {
        link.runtime_handle[HISTORY_PRUNED_THROUGH] = json!(watermark);
    }
    set_cloud_transcript(
        &mut link,
        transcript_id,
        restored.sequence,
        restored.rollout_end,
        true,
    );
    link
}

fn required_transcript_id(payload: &Value) -> Result<String, AppIpcError> {
    string_field(payload, "transcriptId")
        .or_else(|| string_field(payload, "transcript_id"))
        .ok_or_else(|| AppIpcError::new("bad_request", "transcriptId is required"))
}

fn required_u64(payload: &Value, key: &str) -> Result<u64, AppIpcError> {
    payload
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| AppIpcError::new("bad_request", format!("{key} is required")))
}

fn alias_u64(payload: &Value, key: &str, alias: &str) -> Result<u64, AppIpcError> {
    required_u64(payload, key).or_else(|_| required_u64(payload, alias))
}

fn local_task_id(payload: &Value, transcript_id: &str) -> String {
    runtime_task_id(payload).unwrap_or_else(|| transcript_id.to_owned())
}

fn status(
    task_id: &str,
    transcript_id: &str,
    available: bool,
    sequence: u64,
    reason: &str,
) -> Value {
    json!({
        "success": true,
        "available": available,
        "taskId": task_id,
        "transcriptId": transcript_id,
        "importedThrough": sequence,
        "reason": reason,
    })
}

fn cloud_transcript_id(link: &RuntimeTaskLink) -> Option<String> {
    link.runtime_handle
        .get(CLOUD_TRANSCRIPT_HANDLE_KEY)
        .and_then(|value| string_field(value, "transcriptId"))
}

fn transcript_matches(link: &RuntimeTaskLink, transcript_id: &str) -> bool {
    cloud_transcript_id(link)
        .map(|current| current == transcript_id)
        .unwrap_or_else(|| link.local_task_id == transcript_id)
}

fn imported_through(link: &RuntimeTaskLink) -> u64 {
    link.runtime_handle
        .get(CLOUD_TRANSCRIPT_HANDLE_KEY)
        .and_then(|value| value.get("importedThrough"))
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

fn synchronized_rollout_bytes(link: &RuntimeTaskLink) -> u64 {
    link.runtime_handle
        .get(CLOUD_TRANSCRIPT_HANDLE_KEY)
        .and_then(|value| value.get("rolloutBytes"))
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

fn requires_snapshot(link: &RuntimeTaskLink) -> bool {
    synchronized_rollout_bytes(link) == 0
        || link.runtime_handle[CLOUD_TRANSCRIPT_HANDLE_KEY]["requiresSnapshot"] == true
}

fn set_cloud_transcript(
    link: &mut RuntimeTaskLink,
    transcript_id: &str,
    sequence: u64,
    rollout_bytes: u64,
    requires_snapshot: bool,
) {
    if !link.runtime_handle.is_object() {
        link.runtime_handle = json!({});
    }
    link.runtime_handle[CLOUD_TRANSCRIPT_HANDLE_KEY] = json!({
        "transcriptId": transcript_id,
        "importedThrough": sequence,
        "rolloutBytes": rollout_bytes,
        "requiresSnapshot": requires_snapshot,
    });
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{
        cloud_transcript_id, imported_through, requires_snapshot, restored_task_link,
        set_cloud_transcript, RestoredTranscript, RuntimeTaskLink,
    };

    #[test]
    fn export_requires_a_snapshot_without_an_acknowledged_rollout_cursor() {
        let mut link =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
        assert!(requires_snapshot(&link));
        set_cloud_transcript(&mut link, "transcript", 1, 0, false);
        assert!(requires_snapshot(&link));
        set_cloud_transcript(&mut link, "transcript", 1, 1024, false);
        assert!(!requires_snapshot(&link));
    }

    #[test]
    fn restore_preserves_the_requested_local_task_identity() {
        let restored = RestoredTranscript {
            title: "Restored".to_owned(),
            workspace_path: PathBuf::from("/tmp/restored"),
            thread_id: "thread-2".to_owned(),
            sequence: 4,
            rollout_end: 2048,
            history_pruned_through: Some(300),
        };

        let link = restored_task_link("local-task", "cloud-transcript", &restored);

        assert_eq!(link.local_task_id, "local-task");
        assert_eq!(
            cloud_transcript_id(&link).as_deref(),
            Some("cloud-transcript")
        );
        assert_eq!(imported_through(&link), 4);
        assert!(requires_snapshot(&link));
        assert_eq!(link.runtime_handle[super::HISTORY_PRUNED_THROUGH], 300);
    }
}
