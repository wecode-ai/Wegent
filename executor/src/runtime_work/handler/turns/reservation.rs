// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::lifecycle::{native_execution_state, queue_native_execution};

// The admission lock serializes persistence. Undo only the appended turn,
// replaced quota waits and delivery binding if the transaction fails.
#[derive(Default)]
pub(super) struct ReservationDelta {
    delta: AdmittedQueueDelta,
    initial: Option<QueuedTurnSnapshot>,
    binding: Option<(platform_turns::Key, Option<Arc<platform_turns::Delivery>>)>,
    removed: Vec<(i64, SpawnTurnRequest)>,
    appended: Option<i64>,
    position: Option<(usize, bool)>,
}

impl ReservationDelta {
    pub(super) fn begin(
        scheduler: &mut RuntimeTurnScheduler,
        turn: &SpawnTurnRequest,
        delivery: Option<(platform_turns::Key, Arc<platform_turns::Delivery>)>,
        reconciled: bool,
    ) -> Self {
        let mut change = Self::default();
        if !reconciled {
            // Startup must replace the durable queue once. Rollback still uses the same delta.
            change.initial = Some(QueuedTurnSnapshot::default());
        }
        if let Some((key, binding)) = delivery {
            change.binding = Some((key.clone(), scheduler.platform_turns.get(&key).cloned()));
            scheduler.insert_platform_turn(key, binding);
        }
        if turn.platform_command.is_none()
            && !turn.request.extra.contains_key(quota_recovery::MARKER)
        {
            let queue = &mut scheduler.queued_turns;
            let id = &turn.local_task_id;
            let seqs = queue.quota_seqs(id);
            let subtasks: HashSet<_> = seqs
                .iter()
                .filter_map(|&seq| queue.task_subtask_for_seq(seq).map(|(_, subtask)| subtask))
                .collect();
            for subtask in &subtasks {
                for (key, seq, old) in queue.entries_for_task_subtask(id, subtask) {
                    change.delta.before_entries.insert(key, (seq, old));
                }
            }
            for seq in seqs {
                if let Some(old) = queue.remove_by_seq(seq) {
                    change.removed.push((seq, old));
                }
            }
            for subtask in &subtasks {
                change
                    .delta
                    .after_entries
                    .extend(queue.entries_for_task_subtask(id, subtask));
            }
        }
        change
    }

    pub(super) fn finish(
        &mut self,
        scheduler: &RuntimeTurnScheduler,
        id: &str,
        starting: Option<&SpawnTurnRequest>,
    ) {
        if let Some(turn) = starting {
            self.delta.starting.push(turn.clone());
        } else {
            let entry = scheduler.queued_turns.tail_entry();
            self.appended = Some(entry.1);
            self.delta.after_entries.push(entry);
            if !scheduler.active_task_ids.contains_key(id) {
                self.position =
                    scheduler
                        .queued_turns
                        .first_position(id)
                        .map(|(position, turn)| {
                            (
                                position,
                                turn.request.extra.get(RESUME_GOAL_ONLY_MARKER)
                                    == Some(&Value::Bool(true)),
                            )
                        });
            }
        }
        if let Some(snapshot) = &mut self.initial {
            *snapshot = scheduler.queued_turns.snapshot_with_seq();
        }
    }

    fn rollback(self, scheduler: &mut RuntimeTurnScheduler, id: &str) {
        if let Some(seq) = self.appended {
            scheduler.queued_turns.remove_by_seq(seq);
        } else {
            scheduler.release_session(id);
        }
        if let Some((key, old)) = self.binding {
            scheduler.remove_platform_turn(&key);
            if let Some(binding) = old {
                scheduler.insert_platform_turn(key, binding);
            }
        }
        for (seq, turn) in self.removed {
            scheduler.queued_turns.insert_with_seq(seq, turn);
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn commit_reservation(
        &self,
        mut change: ReservationDelta,
        id: &str,
        owner: Option<(String, stand_in_tasks::ScopedFollowupAdmission)>,
    ) -> Result<(), AppIpcError> {
        let reconciled = change.initial.is_none();
        let result = if let Some(snapshot) = change.initial.take() {
            self.persist_turn_queue_with_owner(snapshot, None, &change.delta.starting, owner)
                .await
        } else {
            self.persist_queue_delta(&mut change.delta, owner).await
        };
        if let Err(error) = result {
            change.rollback(
                &mut self.turn_scheduler.lock().expect("turn scheduler poisoned"),
                id,
            );
            return Err(error);
        }
        if reconciled && (change.position.is_some() || !change.removed.is_empty()) {
            let mut changed = false;
            self.store.update_task_without_snapshot(id, |link| {
                if let Some((position, recovering)) = change.position {
                    let before = native_execution_state(link);
                    queue_native_execution(link, position, recovering);
                    changed = before != native_execution_state(link);
                }
                if !change.removed.is_empty() {
                    if let Some(handle) = link.runtime_handle.as_object_mut() {
                        changed |= handle.remove("quotaWait").is_some();
                    }
                }
            });
            if changed {
                emit_runtime_work_changed(&self.event_tx, &self.device_id, id);
            }
        }
        if let Some(turn) = change.delta.starting.first() {
            self.reserve_turn_preparation(turn);
        }
        if reconciled
            && (change.appended.is_some() || !change.removed.is_empty() || change.binding.is_some())
        {
            self.ensure_quota_waker();
            self.quota_wake.notify_one();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reservation_rollback_restores_superseded_wait_and_original_position() {
        let new =
            SpawnTurnRequest::new("retry".into(), "codex".into(), ExecutionRequest::default());
        let mut old = new.clone();
        old.request
            .extra
            .insert(quota_recovery::MARKER.into(), json!({"nextCheckAt": 42}));
        let other =
            SpawnTurnRequest::new("other".into(), "codex".into(), ExecutionRequest::default());
        let mut scheduler =
            RuntimeTurnScheduler::new(RuntimeSettings::uniform(1), VecDeque::from([old, other]));
        let before = scheduler.queued_turns.snapshot_with_seq();
        for queued in [true, false] {
            let mut change = ReservationDelta::begin(&mut scheduler, &new, None, true);
            let starting = if queued {
                scheduler.enqueue_queued(new.clone());
                None
            } else {
                Some(scheduler.enqueue_forced(new.clone()))
            };
            change.finish(&scheduler, "retry", starting.as_ref());
            change.rollback(&mut scheduler, "retry");
            assert!(scheduler.active_task_ids.is_empty());
            assert!(scheduler.queued_turns.snapshot_with_seq().0 == before.0);
        }
    }
}
