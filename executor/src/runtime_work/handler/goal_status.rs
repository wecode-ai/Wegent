// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Default)]
pub(super) struct GoalStatusRevision {
    generation: u64,
    mutating: bool,
}

pub(super) struct GoalStatusRead {
    revision: Arc<Mutex<GoalStatusRevision>>,
    generation: u64,
}

impl GoalStatusRead {
    pub(super) fn apply_if_current(
        self,
        handler: &RuntimeWorkRpcHandler,
        source: &RuntimeTaskLink,
        goal: &Value,
    ) -> Result<bool, AppIpcError> {
        // Only serialize delivery, never the native RPC. Handoff retires the
        // outgoing route under this same per-task gate.
        let gate = handler.task_send_gate_for_canonical_id(&source.local_task_id);
        let _delivery = gate
            .codex_delivery
            .lock()
            .expect("Codex delivery gate poisoned");
        let indexed = handler.check_goal_session(source)?;
        let mut revision = self.revision.lock().expect("Goal status revision poisoned");
        if !indexed || revision.mutating || revision.generation != self.generation {
            return Ok(false);
        }
        handler.hydrate_runtime_task_goal_status(source, string_field(goal, "status"))?;
        revision.generation = revision.generation.wrapping_add(1);
        Ok(true)
    }
}

impl RuntimeTaskLink {
    pub(super) fn same_goal_session(&self, live: &Self) -> bool {
        self.active_segment_id == live.active_segment_id
            && self.runtime == live.runtime
            && runtime_session_id_from_link(self) == runtime_session_id_from_link(live)
    }
}

pub(super) struct GoalStatusMutation(Arc<Mutex<GoalStatusRevision>>);

impl GoalStatusMutation {
    pub(super) fn lock_status(&self) -> std::sync::MutexGuard<'_, GoalStatusRevision> {
        self.0.lock().expect("Goal status revision poisoned")
    }
}

impl Drop for GoalStatusMutation {
    fn drop(&mut self) {
        let mut revision = self.lock_status();
        revision.mutating = false;
        revision.generation = revision.generation.wrapping_add(1);
    }
}

impl RuntimeWorkRpcHandler {
    // A native catalog-only thread has no local projection to update.
    pub(super) fn check_goal_session(&self, source: &RuntimeTaskLink) -> Result<bool, AppIpcError> {
        match self
            .store
            .read_task(&source.local_task_id, |live| source.same_goal_session(live))
        {
            Some(true) => Ok(true),
            None if source.handoff_count == 0 => Ok(false),
            _ => Err(super::tasks::stale_handoff_session()),
        }
    }

    fn goal_status_revision(&self, task: &str) -> Arc<Mutex<GoalStatusRevision>> {
        let task = self.canonical_local_task_id(task);
        let mut revisions = self
            .goal_status_revisions
            .lock()
            .expect("Goal revision map poisoned");
        // A revision is needed only while a reader or mutation can still overlap.
        revisions.retain(|_, revision| revision.strong_count() > 0);
        if let Some(revision) = revisions.get(&task).and_then(Weak::upgrade) {
            return revision;
        }
        let revision = Arc::new(Mutex::new(GoalStatusRevision::default()));
        revisions.insert(task, Arc::downgrade(&revision));
        revision
    }

    pub(super) fn begin_goal_status_read(&self, task: &str) -> GoalStatusRead {
        let revision = self.goal_status_revision(task);
        let generation = revision
            .lock()
            .expect("Goal status revision poisoned")
            .generation;
        GoalStatusRead {
            revision,
            generation,
        }
    }

    /// The caller serializes mutations with the existing Goal status gate.
    pub(super) fn begin_goal_status_mutation(&self, task: &str) -> GoalStatusMutation {
        let revision = self.goal_status_revision(task);
        {
            let mut state = revision.lock().expect("Goal status revision poisoned");
            state.generation = state.generation.wrapping_add(1);
            state.mutating = true;
        }
        GoalStatusMutation(revision)
    }

    pub(super) fn with_goal_status_change(&self, task: &str, update: impl FnOnce(bool)) {
        let revision = self.goal_status_revision(task);
        let mut revision = revision.lock().expect("Goal status revision poisoned");
        revision.generation = revision.generation.wrapping_add(1);
        update(revision.mutating);
    }
}
