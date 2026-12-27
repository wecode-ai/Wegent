//! Removing a queued event does not cancel the task waiting on its siblings.
use super::*;
use crate::runtime_work::handler::control::connection_events::ci;
use crate::runtime_work::lifecycle::{
    native_execution_state, settle_native_execution, NativeExecutionPhase,
};
use command_journal::CommandState;

impl RuntimeWorkRpcHandler {
    // Restart can discard a queued worktree turn before the first queue
    // commit. Only a released, never-started command proves non-delivery.
    pub(in crate::runtime_work::handler) fn ci_command_discarded(
        &self,
        task: &str,
        operation: &str,
    ) -> bool {
        self.command_journal
            .lock()
            .expect("command journal poisoned")
            .get(&command_journal::key(task, operation))
            .is_some_and(|command| {
                command.native.is_none()
                    && command.resource_event_keys.is_empty()
                    && (command.state == CommandState::Cancelled
                        || (command.state == CommandState::Queued
                            && ci::is_ci_input(&command.turn.request)
                            && command.turn.request.extra["resource_event_keys"]
                                .as_array()
                                .is_some_and(|keys| !keys.is_empty())))
            })
    }

    pub(in crate::runtime_work::handler) async fn remove_queued_ci_command(
        &self,
        task: &str,
        id: &str,
        record: &Value,
    ) -> Result<bool, AppIpcError> {
        let operation = self
            .ci_delivery_operation(task, id, record)
            .ok_or_else(ci::projection_error)?;
        let guard = self.turn_queue_operation.lock().await;
        if self.queue_restore_failed || self.queue_isolation.tasks.contains(task) {
            return Err(ci::projection_error());
        }
        let subtask = {
            let journal = self
                .command_journal
                .lock()
                .expect("command journal poisoned");
            let Some(command) = journal.get(&command_journal::key(task, operation)) else {
                return Ok(false);
            };
            match command.state {
                CommandState::Queued => {
                    if !ci::matches_queued_delivery(command, record) {
                        return Err(ci::projection_error());
                    }
                    Some(command.turn.request.subtask_id.clone())
                }
                // Recovery can resume between the queue commit and task projection.
                CommandState::Cancelled => None,
                _ => return Ok(false),
            }
        };
        if let Some(subtask) = subtask {
            // The first queue write must also retire entries filtered at startup
            // (for example, managed worktrees). Never reinsert them to run.
            if !self.queue_reconciled.load(Ordering::Acquire) {
                let restored = self
                    .turn_scheduler
                    .lock()
                    .expect("turn scheduler poisoned")
                    .queued_turns
                    .snapshot_with_seq();
                self.persist_turn_queue(restored, None, &[]).await?;
            }
            let queued = self
                .command_journal
                .lock()
                .expect("command journal poisoned")
                .get(&command_journal::key(task, operation))
                .ok_or_else(ci::projection_error)?
                .state
                == CommandState::Queued;
            if queued {
                self.remove_ci_queue_entry(task, &subtask, operation)
                    .await?;
            }
        }
        let (active, queued, wake) = {
            let scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            let queued = scheduler.queued_turns.contains_task(task);
            (
                scheduler.active_task_ids.contains_key(task),
                queued,
                queued && scheduler.has_schedulable_kind(),
            )
        };
        let mut restored = false;
        if !active && !self.store.is_deleted_archived_task_id(task) {
            let discarded = self.ci_command_discarded(task, operation);
            self.store
                .update_task_after_queue_change(
                    task,
                    || drop(guard),
                    |link| {
                        if !ci::bound(record, link) {
                            return;
                        }
                        let native = native_execution_state(link);
                        restored = discarded && ci::restore_parked_wait(link, operation);
                        if queued {
                            return;
                        }
                        if restored {
                            // A late question can park the input either before or
                            // after local execution starts. Retire only its admission.
                            if native.as_ref().is_some_and(|state| {
                                state.awaits_admission()
                                    || (state.phase == NativeExecutionPhase::Starting
                                        && state.process_generation.is_none()
                                        && state.request_turn_id.is_none())
                            }) {
                                settle_native_execution(link, "succeeded");
                                return;
                            }
                            if native.is_none()
                                && (is_claude_runtime(&link.runtime) || link.runtime == "acp")
                                && matches!(link.status.as_str(), "active" | "queued")
                            {
                                // Shell runtimes have no native admission state.
                                link.updated_at = link.updated_at.max(now_ms());
                                link.completed_at = Some(link.updated_at);
                                apply_local_execution_state(link, false, None);
                                if let Some(handle) = link.runtime_handle.as_object_mut() {
                                    handle.remove("queuePosition");
                                }
                                return;
                            }
                        }
                        if link.running || link.interaction_status.is_some() {
                            return;
                        }
                        let result = &link.runtime_handle["standInResult"];
                        let same_turn = result["generation"]
                            == crate::runtime_work::stand_in_result::completion_generation(
                                &link.runtime_handle,
                            );
                        let settled_status = same_turn.then(|| result["status"].as_str()).flatten();
                        let completed_on_turn = matches!(
                            settled_status,
                            Some("waiting_ci" | "done" | "cancelled" | "failed")
                        );
                        let outcome = match settled_status {
                            Some("waiting_ci" | "done") => "succeeded",
                            Some("failed") => "failed",
                            _ => "cancelled",
                        };
                        if link.status == "active"
                            && native.is_none()
                            && link.runtime == "codex"
                            && completed_on_turn
                        {
                            // Codex queue liveness is not persisted. The bound result
                            // proves that this precise turn already completed.
                            crate::runtime_work::lifecycle::begin_native_request(link);
                        } else if link.status != "queued"
                            || !native.is_some_and(|state| state.awaits_admission())
                        {
                            return;
                        }
                        settle_native_execution(link, outcome);
                    },
                )
                .ok_or_else(ci::projection_error)?;
        } else {
            drop(guard);
        }
        if wake {
            self.quota_wake.notify_one();
        }
        emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
        self.wake_message_sequence(task);
        Ok(restored)
    }

    // Queue keys include a per-subtask ordinal. Only this group can be renumbered.
    async fn remove_ci_queue_entry(
        &self,
        task: &str,
        subtask: &str,
        operation: &str,
    ) -> Result<(), AppIpcError> {
        let (before, after, seq, removed) = {
            let mut scheduler = self.turn_scheduler.lock().expect("turn scheduler poisoned");
            let queue = &mut scheduler.queued_turns;
            let entries = queue.entries_for_task_subtask(task, subtask);
            let mut matches = entries.iter().filter(|(_, _, turn)| {
                turn.platform_command.is_none()
                    && turn
                        .request
                        .extra
                        .get("runtime_command_id")
                        .and_then(Value::as_str)
                        == Some(operation)
            });
            let (_, seq, turn) = matches.next().ok_or_else(ci::projection_error)?;
            if matches.next().is_some() || !ci::is_ci_input(&turn.request) {
                return Err(ci::projection_error());
            }
            let seq = *seq;
            let removed = queue.remove_by_seq(seq).ok_or_else(ci::projection_error)?;
            let before = entries
                .into_iter()
                .map(|(key, seq, turn)| (key, (seq, turn)))
                .collect();
            (
                before,
                queue.entries_for_task_subtask(task, subtask),
                seq,
                removed,
            )
        };
        if let Err(error) = self.persist_removed_queued_turns(before, after).await {
            self.turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .queued_turns
                .insert_with_seq(seq, removed);
            return Err(error);
        }
        Ok(())
    }
}
