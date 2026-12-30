// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Decide which scheduled occurrences may still enter execution.
use super::*;

impl Automation {
    pub fn owns_arrangement(&self, binding: &ArrangementBinding) -> bool {
        binding.automation_version == self.version
            && self.task_request["standInOwner"]["userId"] == binding.user_id
            && self.task_request["standInOwner"]["roleId"] == binding.role_id
    }

    fn supersedes(&self, run: &AutomationRun, now: DateTime<Utc>) -> bool {
        let calendar = &self.task_request["standInCalendar"];
        // History windows and built-in reviews own distinct source cursors.
        run.status == AutomationRunStatus::Pending
            && run.trigger == "scheduled"
            && run.task_id.is_none()
            && run.automation_id == self.id
            && run.coordination.as_ref().is_some_and(|b| self.owns_arrangement(b))
            && calendar.is_object()
            && calendar["template"].is_null()
            && calendar["historyWindowHours"].is_null()
            && !matches!(self.schedule, AutomationSchedule::OneTime { .. })
            // Registration sets last_run_at and created_at together. A single offline
            // catch-up may have an older scheduled_for. Before the first scheduler
            // tick, next_run_at can already be due.
            && [self.last_run_at, self.next_run_at]
                .into_iter()
                .flatten()
                .any(|at| run.created_at < at && at <= now)
    }
}

impl AutomationStore {
    pub fn allow_calendar_dispatch(
        &self,
        automation: &Automation,
        run: &AutomationRun,
        now: DateTime<Utc>,
        has_receipt: impl Fn(&AutomationRun) -> bool,
    ) -> Result<bool, String> {
        if automation.supersedes(run, now) {
            // Recover an accepted command independently of other pending writes.
            if has_receipt(run) {
                return Ok(true);
            }
            let mut active: Vec<_> = self
                .lock_state()?
                .active_calendar_runs(&automation.id)
                .cloned()
                .collect();
            self.coalesce_calendar_runs(&mut active, now, has_receipt)?;
            return Ok(active
                .iter()
                .any(|item| item.id == run.id && item.status == AutomationRunStatus::Pending));
        }
        self.allow_dispatch(automation, run, now)
    }

    /// Persist one batch for a discovery pass, whether it covers one calendar
    /// or all calendars. Never nest the store lock with the command journal.
    pub fn coalesce_calendar_runs(
        &self,
        runs: &mut [AutomationRun],
        now: DateTime<Utc>,
        has_receipt: impl Fn(&AutomationRun) -> bool,
    ) -> Result<(), String> {
        let state = self.lock_state()?;
        let mut stale: Vec<_> = runs
            .iter_mut()
            .filter(|run| self.superseded(&state, run, now))
            .collect();
        drop(state);
        stale.retain(|run| !has_receipt(run));
        if stale.is_empty() {
            return Ok(());
        }
        self.skip_superseded(stale, now)
    }

    fn superseded(&self, state: &AutomationState, run: &AutomationRun, now: DateTime<Utc>) -> bool {
        state
            .automations
            .get(&run.automation_id)
            .is_some_and(|a| self.permits(a) && a.supersedes(run, now))
    }

    fn skip_superseded(
        &self,
        stale: Vec<&mut AutomationRun>,
        now: DateTime<Utc>,
    ) -> Result<(), String> {
        let mut state = self.lock_state()?;
        let mut previous = Vec::with_capacity(stale.len());
        for snapshot in stale {
            let Some(&position) = state.run_positions.get(&snapshot.id) else {
                continue;
            };
            let run = &state.runs[position].run;
            if run.id == snapshot.id && self.superseded(&state, run, now) {
                previous.push((position, run.updated_at, snapshot));
                let run = &mut state.runs[position].run;
                run.status = AutomationRunStatus::Skipped;
                run.updated_at = now;
            }
        }
        if previous.is_empty() {
            return Ok(());
        }
        let persisted = self.write_state(&state);
        let AutomationState {
            calendar_index,
            runs,
            ..
        } = &mut *state;
        if let Err(error) = persisted {
            // Keep the queue head for retry without attempting another write for
            // each affected calendar during the same discovery pass.
            for (position, updated_at, _) in previous {
                let run = &mut runs[position].run;
                run.status = AutomationRunStatus::Pending;
                run.updated_at = updated_at;
                if let Some(binding) = &run.coordination {
                    calendar_index.defer_intake(binding.user_id, run);
                }
            }
            return Err(error);
        }
        for (position, _, snapshot) in previous {
            let run = &runs[position].run;
            calendar_index.update_active_run(run);
            snapshot.status = run.status;
            snapshot.updated_at = run.updated_at;
        }
        Ok(())
    }

    pub fn allow_dispatch(
        &self,
        automation: &Automation,
        run: &AutomationRun,
        now: DateTime<Utc>,
    ) -> Result<bool, String> {
        if run.trigger == "manual" {
            return Ok(true);
        }
        match scheduled_dispatch_allowed(&automation.schedule, now) {
            Ok(true) => Ok(true),
            result => {
                let error = result
                    .err()
                    .unwrap_or_else(|| "scheduled execution skipped on a China non-workday".into());
                self.update_run(&run.id, |run| {
                    run.status = AutomationRunStatus::Skipped;
                    run.error = Some(error);
                })?;
                Ok(false)
            }
        }
    }
}
