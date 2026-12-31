// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::events::{
    ceil_char_boundary, push_limited_tool_output, MAX_TOOL_OUTPUT_BUFFER_BYTES,
};
use crate::runtime_work::store::PENDING_TERMINAL_CLEANUP;
use crate::runtime_work::transcript::tool_update_from_notification;

/// The commands the current turn has running, by item ID.
///
/// A stop holds it across the interrupt, so a command that starts in that
/// window stays visible after the settling turn dropped its transcript.
#[derive(Default)]
pub(super) struct RunningCommands(Mutex<TurnCommands>);

#[derive(Default)]
struct TurnCommands {
    turn_id: Option<String>,
    item_ids: HashSet<String>,
}

impl RunningCommands {
    /// Notifications must arrive in order: a later turn forgets the commands
    /// of the one before, which outlive it on purpose.
    pub(super) fn record(&self, message: &Value) {
        let mut running = self
            .0
            .lock()
            .expect("running commands lock should not be poisoned");
        let turn_id = codex_notification_turn_id(message);
        if turn_id.is_some() && running.turn_id != turn_id {
            running.turn_id = turn_id;
            running.item_ids.clear();
        }
        let notification = codex_notification(message);
        if !matches!(
            notification.method.as_str(),
            "item/started" | "item/completed"
        ) {
            return;
        }
        let raw = notification
            .params
            .get("item")
            .unwrap_or(notification.params);
        Self::record_item(&mut running, raw);
    }

    pub(super) fn record_transcript_item(&self, item: &Value) {
        let mut running = self
            .0
            .lock()
            .expect("running commands lock should not be poisoned");
        Self::record_item(&mut running, item);
    }

    fn record_item(running: &mut TurnCommands, raw: &Value) {
        let payload = crate::runtime_work::util::codex_wrapped_item_payload(raw);
        let item = match payload {
            Some(event) if item_type(raw) == "eventmsg" && item_type(event) == "itemcompleted" => {
                event.get("item").unwrap_or(event)
            }
            _ => payload.unwrap_or(raw),
        };
        if item_type(item) != "commandexecution" {
            return;
        }
        let Some(id) = item
            .get("id")
            .or_else(|| raw.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return;
        };
        // A yielded command completes its item while its process keeps running.
        if item.get("status").and_then(Value::as_str) == Some("inProgress") {
            running.item_ids.insert(id.to_owned());
        } else {
            running.item_ids.remove(id);
        }
    }

    pub(super) fn any(&self) -> bool {
        !self
            .0
            .lock()
            .expect("running commands lock should not be poisoned")
            .item_ids
            .is_empty()
    }
}

/// What a stop must clean, captured before its first stop signal.
pub(super) struct StoppingTurnTerminals {
    thread_id: Option<String>,
    commands: Vec<Arc<RunningCommands>>,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn background_terminal_count(&self) -> usize {
        self.store.background_terminal_count()
    }

    pub(super) fn record_background_terminal_notification(&self, task_id: &str, message: &Value) {
        let notification = codex_notification(message);
        // Keep streaming and persisted transcripts in one atomic handoff.
        let mut active_items = self.active_codex_transcript_items.lock().ok();
        let update = match notification.method.as_str() {
            "item/commandExecution/outputDelta" => {
                let Some(item_id) = string_field(notification.params, "itemId") else {
                    return;
                };
                let Some(delta) = raw_string_field(notification.params, "delta") else {
                    return;
                };
                if let Some(item) = active_items
                    .as_mut()
                    .and_then(|active| active.get_mut(task_id))
                    .and_then(|turn| turn.item_mut(&item_id))
                {
                    append_command_output(item, "aggregatedOutput", &delta);
                }
                (item_id, json!({"tool_output_delta": delta}))
            }
            "item/completed"
                if item_type(&notification_item(notification.params)) == "commandexecution" =>
            {
                let Some(update) = tool_update_from_notification(notification.params) else {
                    return;
                };
                update
            }
            _ => return,
        };
        let delta = update.1["tool_output_delta"].as_str();
        self.store
            .update_completed_codex_command(task_id, &update.0, |block| {
                if let Some(delta) = delta {
                    append_command_block_output(block, delta)
                } else if let Some(updates) = update.1.as_object() {
                    if updates["status"] == "pending"
                        && matches!(
                            block.get("status").and_then(Value::as_str),
                            Some("done" | "error")
                        )
                    {
                        return 0;
                    }
                    let mut byte_delta = 0isize;
                    for (key, value) in updates {
                        let new_len = crate::json_size::encoded_len(value) as isize;
                        let old_len = block
                            .get(key)
                            .map_or(0, |old| crate::json_size::encoded_len(old) as isize);
                        byte_delta = byte_delta.saturating_add(new_len.saturating_sub(old_len));
                        block.insert(key.clone(), value.clone());
                    }
                    byte_delta
                } else {
                    0
                }
            });
        drop(active_items);
    }

    /// Whether the task's active Codex turn still owns a running command.
    ///
    /// Codex keeps a command that outlives its yield window (a background
    /// terminal) alive across `turn/interrupt`, so a stop must clean it too.
    pub(super) fn active_turn_has_running_command(&self, task_id: &str) -> bool {
        let Ok(active_items) = self.active_codex_transcript_items.lock() else {
            return false;
        };
        active_items
            .get(task_id)
            .is_some_and(|turn| turn.running_commands.any())
    }

    /// Stops the background terminals a cancelled turn left running.
    /// Returns false when Codex did not confirm the cleanup in time.
    async fn stop_cancelled_turn_terminals(
        &self,
        thread_id: &str,
        deadline: tokio::time::Instant,
        register_route: bool,
    ) -> bool {
        let result = tokio::time::timeout_at(deadline, async {
            let method = "thread/backgroundTerminals/clean";
            let params = json!({"threadId": thread_id});
            if register_route {
                self.call_codex_thread_method(method, params).await
            } else {
                // The switch already checked the binding. Rebinding an idle
                // thread here could change the very snapshot we are retiring.
                self.ensure_notification_router().await;
                self.codex_app_server.request(method, params).await
            }
        })
        .await;
        let error = match result {
            Ok(Ok(_)) => return true,
            Ok(Err(error)) => error,
            Err(_) => "timed out".to_owned(),
        };
        log_executor_event(
            "runtime work cancelled turn background terminal cleanup failed",
            &[("thread_id", thread_id.to_owned()), ("error", error)],
        );
        false
    }

    /// The thread whose background terminals stopping this task's running turn
    /// must clean: one with a running command, or one whose last clean failed.
    pub(super) fn terminal_cleanup_thread(&self, task_id: &str) -> Option<String> {
        let link = self.local_task_link(task_id)?;
        if !link.runtime.eq_ignore_ascii_case("codex") {
            return None;
        }
        let thread_id = runtime_session_id_from_link(&link)?;
        (self.active_turn_has_running_command(task_id)
            || pending_terminal_cleanup(&link, &thread_id))
        .then_some(thread_id)
    }

    /// Captures what stopping this task's running turn must clean. Take it
    /// before the first stop signal: a settling turn drops its own records.
    pub(super) fn stopping_turn_terminals(&self, task_id: &str) -> StoppingTurnTerminals {
        let execution = self
            .active_local_executions
            .lock()
            .expect("active local execution map lock should not be poisoned")
            .get(task_id)
            .map(|control| Arc::clone(&control.running_commands));
        // A native turn can run without a local execution.
        let turn = self
            .active_codex_transcript_items
            .lock()
            .ok()
            .and_then(|items| Some(Arc::clone(&items.get(task_id)?.running_commands)));
        StoppingTurnTerminals {
            thread_id: self.terminal_cleanup_thread(task_id),
            commands: execution.into_iter().chain(turn).collect(),
        }
    }

    /// Cleans what a stopped turn left running, including a command that
    /// started after the stop began. Returns false while cleanup is pending.
    pub(super) async fn finish_stopping_turn_terminals(
        &self,
        task_id: &str,
        stopping: &StoppingTurnTerminals,
        deadline: tokio::time::Instant,
    ) -> bool {
        let thread_id = stopping
            .thread_id
            .clone()
            .or_else(|| self.terminal_cleanup_thread(task_id))
            .or_else(|| {
                let link = self.local_task_link(task_id)?;
                (link.runtime.eq_ignore_ascii_case("codex")
                    && stopping.commands.iter().any(|commands| commands.any()))
                .then(|| runtime_session_id_from_link(&link))
                .flatten()
            });
        self.finish_cancelled_turn_terminals(task_id, thread_id.as_deref(), deadline)
            .await
    }

    /// The thread of a failed earlier cleanup this task still owes, if any.
    pub(super) fn retained_terminal_cleanup_thread(&self, task_id: &str) -> Option<String> {
        let link = self.local_task_link(task_id)?;
        let thread_id = runtime_session_id_from_link(&link)?;
        pending_terminal_cleanup(&link, &thread_id).then_some(thread_id)
    }

    /// A successful stop stays settled even when exporting or committing the
    /// handoff subsequently fails. Only a failed stop merits a thread-wide clean.
    pub(super) async fn retry_stopped_terminals_before_handoff(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<Option<String>, AppIpcError> {
        let Some(pending) = link.runtime_handle.get(PENDING_TERMINAL_CLEANUP) else {
            return Ok(link.snapshot_revision.clone());
        };
        let failed = || {
            AppIpcError::new(
                "background_terminals_clean_failed",
                "Retry the switch after the previous Codex commands have stopped.",
            )
        };
        let thread_id = pending
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(failed)?;
        let still_pending = |current: &RuntimeTaskLink| {
            !current.running
                && current.active_segment_id == link.active_segment_id
                && is_codex_runtime(&current.runtime)
                && runtime_session_id_from_link(current).as_deref() == Some(thread_id)
                && pending_terminal_cleanup(current, thread_id)
        };
        if !still_pending(link) {
            return Err(failed());
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let gate = self.terminal_cleanup_gate(thread_id);
        let _cleanup = tokio::time::timeout_at(deadline, gate.lock())
            .await
            .map_err(|_| failed())?;
        // An explicit clean can run outside the task's send gate.
        if !self.store.task_index_is_readable()
            || self.store.read_loaded_task(&link.local_task_id, |current| {
                current.snapshot_revision == link.snapshot_revision && still_pending(current)
            }) != Some(true)
            || tokio::time::Instant::now() >= deadline
            || !self
                .stop_cancelled_turn_terminals(thread_id, deadline, false)
                .await
        {
            return Err(failed());
        }
        self.store
            .acknowledge_terminal_cleanup(
                &link.local_task_id,
                link.snapshot_revision.as_deref(),
                still_pending,
            )
            .map_err(|_| {
                AppIpcError::new("storage_error", "Could not settle the pending Codex stop")
            })?
            .map(Some)
            .ok_or_else(|| {
                AppIpcError::new("segment_conflict", "Conversation changed during cleanup")
            })
    }

    /// Serializes a thread's cleanups with their pending-marker updates, so an
    /// older success cannot erase the record of a newer failure.
    pub(super) fn terminal_cleanup_gate(
        &self,
        thread_id: &str,
    ) -> Arc<super::collection::TaskSendGate> {
        self.task_send_gate_for_canonical_id(&format!("terminal-cleanup:{thread_id}"))
    }

    /// Cleans the terminals of a stopped turn when it needs it, recording a
    /// failure for the next stop to retry. Returns false while cleanup is pending.
    pub(super) async fn finish_cancelled_turn_terminals(
        &self,
        task_id: &str,
        cleanup_thread_id: Option<&str>,
        deadline: tokio::time::Instant,
    ) -> bool {
        let Some(thread_id) = cleanup_thread_id else {
            return true;
        };
        // Waiting behind another cleanup counts against the stop's own budget.
        let gate = self.terminal_cleanup_gate(thread_id);
        let Ok(_cleanup) = tokio::time::timeout_at(deadline, gate.lock()).await else {
            // Keep the obligation: the next stop retries it.
            self.record_pending_terminal_cleanup(task_id, thread_id, true);
            return false;
        };
        let stopped = tokio::time::Instant::now() < deadline
            && self
                .stop_cancelled_turn_terminals(thread_id, deadline, true)
                .await;
        self.record_pending_terminal_cleanup(task_id, thread_id, !stopped);
        stopped
    }

    /// Remembers a failed cleanup so the next stop retries it instead of
    /// reporting a thread whose terminals may still run as stopped.
    pub(super) fn record_pending_terminal_cleanup(
        &self,
        task_id: &str,
        thread_id: &str,
        pending: bool,
    ) {
        let Some(link) = self.local_task_link(task_id) else {
            return;
        };
        if pending_terminal_cleanup(&link, thread_id) == pending {
            return;
        }
        self.store.update_task_without_snapshot(task_id, |link| {
            if pending {
                link.runtime_handle[PENDING_TERMINAL_CLEANUP] = json!(thread_id);
            } else if let Some(handle) = link.runtime_handle.as_object_mut() {
                handle.remove(PENDING_TERMINAL_CLEANUP);
            }
        });
    }

    pub(super) async fn clean_background_terminals(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let link = self.task_link_from_payload(&payload, false).await?;
        if link.runtime != "codex" {
            return Err(AppIpcError::new(
                "unsupported_runtime",
                "Background terminals require Codex",
            ));
        }
        let thread_id = codex_thread_id_from_link(&link)
            .ok_or_else(|| AppIpcError::new("missing_session", "The task has no Codex thread"))?;
        let gate = self.terminal_cleanup_gate(&thread_id);
        let _cleanup = gate.lock().await;
        self.call_codex_thread_method(
            "thread/backgroundTerminals/clean",
            json!({"threadId": thread_id}),
        )
        .await
        .map_err(|error| AppIpcError::new("background_terminals_clean_failed", error))?;
        // An explicit clean settles a stop's failed cleanup too.
        self.record_pending_terminal_cleanup(&link.local_task_id, &thread_id, false);
        Ok(task_action_success(&link))
    }
}

fn pending_terminal_cleanup(link: &RuntimeTaskLink, thread_id: &str) -> bool {
    link.runtime_handle[PENDING_TERMINAL_CLEANUP].as_str() == Some(thread_id)
}

fn append_command_output(value: &mut Value, field: &str, delta: &str) {
    if let Some(Value::String(output)) = value.get_mut(field) {
        push_limited_tool_output(output, delta);
        return;
    }
    let mut output = String::new();
    push_limited_tool_output(&mut output, delta);
    value[field] = Value::String(output);
}

fn json_string_content_len(text: &str) -> usize {
    // JSON string escaping is character-local; subtracting the 2 surrounding quotes
    // yields the exact escaped byte count contributed by `text`.
    crate::json_size::encoded_len(text).saturating_sub(2)
}

fn append_command_block_output(block: &mut serde_json::Map<String, Value>, delta: &str) -> isize {
    if let Some(Value::String(output)) = block.get_mut("tool_output") {
        if output.len().saturating_add(delta.len()) <= MAX_TOOL_OUTPUT_BUFFER_BYTES {
            output.push_str(delta);
            return json_string_content_len(delta) as isize;
        }
        if delta.len() < MAX_TOOL_OUTPUT_BUFFER_BYTES {
            // Once capped at MAX_TOOL_OUTPUT_BUFFER_BYTES, only the dropped prefix
            // (<= delta.len() + 3 bytes) and `delta` change the encoded length.
            let overflow = output.len() + delta.len() - MAX_TOOL_OUTPUT_BUFFER_BYTES;
            let boundary = ceil_char_boundary(output, overflow);
            let removed = json_string_content_len(&output[..boundary]) as isize;
            let added = json_string_content_len(delta) as isize;
            output.drain(..boundary);
            output.push_str(delta);
            return added.saturating_sub(removed);
        }
        let before = crate::json_size::encoded_len(output.as_str()) as isize;
        push_limited_tool_output(output, delta);
        let after = crate::json_size::encoded_len(output.as_str()) as isize;
        return after.saturating_sub(before);
    }
    let before = block
        .get("tool_output")
        .map_or(0, |value| crate::json_size::encoded_len(value) as isize);
    let mut output = String::new();
    push_limited_tool_output(&mut output, delta);
    let after = crate::json_size::encoded_len(output.as_str()) as isize;
    block.insert("tool_output".into(), Value::String(output));
    after.saturating_sub(before)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command_message(mut message: Value) -> Value {
        message["runtimeItems"] =
            json!([{ "id": "command-1", "type": "block", "block": message["blocks"][0].clone() }]);
        message
    }

    #[test]
    fn background_terminal_snapshot_preserves_live_output_after_reload() {
        let mut link =
            RuntimeTaskLink::new_pending("task-1".into(), "/project".into(), "Task".into());
        link.thread_id = Some("thread-1".into());
        append_completed_transcript_messages(
            &mut link.runtime_handle,
            "thread-1",
            vec![command_message(json!({
                "id": "assistant-1", "role": "assistant", "status": "done", "content": "Started",
                "blocks": [{"id": "command-1", "status": "pending", "tool_output": "ready\n", "render_payload": {"kind": "command_execution", "status": "inProgress"}}],
            }))],
        );
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        link.status = "archived".into();
        handler.store.upsert_task(link);
        let reads = handler.store.full_task_read_count();
        assert_eq!(handler.background_terminal_count(), 1);
        assert_eq!(handler.store.full_task_read_count(), reads);
        handler.record_background_terminal_notification(
            "task-1",
            &json!({
                "method": "item/commandExecution/outputDelta",
                "params": {"itemId": "command-1", "delta": "tick\n"}
            }),
        );
        let link = handler.store.get_task("task-1").unwrap();
        let mut messages = vec![command_message(json!({
            "id": "assistant-1", "role": "assistant", "status": "done", "content": "Started",
            "blocks": [{"id": "command-1", "status": "pending", "tool_output": "ready\n", "render_payload": {"kind": "command_execution", "status": "inProgress"}}],
        }))];
        merge_latest_completed_transcript_messages(&mut messages, &link, None, None);
        assert_eq!(messages[0]["blocks"][0]["tool_output"], "ready\ntick\n");
        assert_eq!(
            messages[0]["runtimeItems"][0]["block"]["tool_output"],
            "ready\ntick\n"
        );
        assert_eq!(
            messages[0]["blocks"][0]["render_payload"]["status"],
            "inProgress"
        );
    }

    #[test]
    fn background_terminal_snapshot_retains_buffer_when_native_exit_omits_output() {
        let mut link =
            RuntimeTaskLink::new_pending("task-1".into(), "/project".into(), "Task".into());
        link.thread_id = Some("thread-1".into());
        append_completed_transcript_messages(
            &mut link.runtime_handle,
            "thread-1",
            vec![command_message(json!({
                "id": "assistant-1", "role": "assistant", "status": "done", "content": "Started",
                "blocks": [{"id": "command-1", "status": "pending", "tool_output": "ready\n", "render_payload": {"kind": "command_execution", "status": "inProgress"}}],
            }))],
        );
        let mut messages = vec![command_message(json!({
            "id": "assistant-1", "role": "assistant", "status": "done", "content": "Started",
            "blocks": [{"id": "command-1", "status": "done", "render_payload": {"kind": "command_execution", "status": "completed", "exitCode": 0}}],
        }))];
        merge_latest_completed_transcript_messages(&mut messages, &link, None, None);
        assert_eq!(messages[0]["blocks"][0]["tool_output"], "ready\n");
        assert_eq!(messages[0]["blocks"][0]["status"], "done");
        assert_eq!(
            messages[0]["runtimeItems"][0]["block"]["tool_output"],
            "ready\n"
        );
        assert_eq!(messages[0]["runtimeItems"][0]["block"]["status"], "done");
    }

    #[test]
    fn background_terminal_snapshot_does_not_overwrite_native_exit() {
        let mut link =
            RuntimeTaskLink::new_pending("task-1".into(), "/project".into(), "Task".into());
        link.thread_id = Some("thread-1".into());
        append_completed_transcript_messages(
            &mut link.runtime_handle,
            "thread-1",
            vec![command_message(json!({
                "id": "assistant-1", "role": "assistant", "status": "done", "content": "Started",
                "blocks": [{"id": "command-1", "status": "pending", "render_payload": {"kind": "command_execution", "status": "inProgress"}}],
            }))],
        );
        let mut messages = vec![command_message(json!({
            "id": "assistant-1", "role": "assistant", "status": "done", "content": "Started",
            "blocks": [{"id": "command-1", "status": "done", "tool_output": "finished", "render_payload": {"kind": "command_execution", "status": "completed", "exitCode": 0}}],
        }))];
        merge_latest_completed_transcript_messages(&mut messages, &link, None, None);
        assert_eq!(messages[0]["blocks"][0]["status"], "done");
        assert_eq!(messages[0]["blocks"][0]["tool_output"], "finished");
        assert_eq!(messages[0]["blocks"][0]["render_payload"]["exitCode"], 0);
        assert_eq!(
            messages[0]["runtimeItems"][0]["block"]["render_payload"]["exitCode"],
            0
        );
    }

    #[test]
    fn append_command_block_output_tracks_exact_encoded_delta() {
        let mut block = serde_json::Map::new();
        let mut tracked = 0isize;
        for chunk in ["hello\n", "\"quoted\"\\path\t\u{0007}", "tail"] {
            tracked += append_command_block_output(&mut block, chunk);
            assert_eq!(
                tracked as usize,
                crate::json_size::encoded_len(&block["tool_output"])
            );
        }
        let overflow = "x".repeat(MAX_TOOL_OUTPUT_BUFFER_BYTES + 128);
        tracked += append_command_block_output(&mut block, &overflow);
        assert_eq!(
            tracked as usize,
            crate::json_size::encoded_len(&block["tool_output"])
        );
        // Steady-state small appends at the 512 KiB cap crossing multi-byte UTF-8
        // and escaped characters must keep exact encoded length without full re-encoding.
        let mut steady_block = serde_json::Map::new();
        let mut steady_tracked = append_command_block_output(
            &mut steady_block,
            &format!(
                "中文\"\\\n{}",
                "a".repeat(MAX_TOOL_OUTPUT_BUFFER_BYTES - 12)
            ),
        );
        assert_eq!(
            steady_tracked as usize,
            crate::json_size::encoded_len(&steady_block["tool_output"])
        );
        for chunk in ["\"escape\n", "边界测试\\t", "\u{0007}end"] {
            steady_tracked += append_command_block_output(&mut steady_block, chunk);
            assert!(
                steady_block["tool_output"].as_str().unwrap().len() <= MAX_TOOL_OUTPUT_BUFFER_BYTES
            );
            assert_eq!(
                steady_tracked as usize,
                crate::json_size::encoded_len(&steady_block["tool_output"])
            );
        }
    }
}
