// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
use std::time::Duration;
use std::{
    sync::{Condvar, Mutex},
    time::Instant,
};

#[derive(Default)]
pub(super) struct ReaperRegistry {
    state: Mutex<ReaperState>,
    changed: Condvar,
}

#[derive(Default)]
struct ReaperState {
    pending: usize,
    failed: usize,
    abandoned: usize,
    closed: bool,
}

pub(super) struct ReapCompletion<'a> {
    registry: &'a ReaperRegistry,
    confirmed: bool,
    failed: bool,
}

impl ReaperRegistry {
    pub(super) fn register(&self) -> std::io::Result<ReapCompletion<'_>> {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return Err(std::io::Error::other(
                "Cannot start a Codex process after executor shutdown",
            ));
        }
        state.pending += 1;
        Ok(ReapCompletion {
            registry: self,
            confirmed: false,
            failed: false,
        })
    }

    #[cfg(test)]
    pub(super) fn wait(&self, budget: Duration) -> Result<(), String> {
        self.wait_until(Instant::now() + budget)
    }

    pub(super) fn wait_until(&self, deadline: Instant) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        // Seal registration before observing pending work, using the same lock.
        state.closed = true;
        loop {
            if state.failed > 0 || state.abandoned > 0 {
                return Err("Could not confirm a dropped Codex process tree exited".into());
            }
            if state.pending == 0 {
                return Ok(());
            }
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or("Timed out waiting for dropped Codex process trees to exit")?;
            (state, _) = self.changed.wait_timeout(state, remaining).unwrap();
        }
    }
}

impl ReapCompletion<'_> {
    pub(super) fn confirm(&mut self) {
        if self.failed {
            self.registry.state.lock().unwrap().failed -= 1;
            self.failed = false;
            self.registry.changed.notify_all();
        }
        self.confirmed = true;
    }

    pub(super) fn fail(&mut self) {
        if self.failed || self.confirmed {
            return;
        }
        self.registry.state.lock().unwrap().failed += 1;
        self.failed = true;
        self.registry.changed.notify_all();
    }
}

impl Drop for ReapCompletion<'_> {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock().unwrap();
        state.pending -= 1;
        state.abandoned += usize::from(!self.confirmed);
        state.failed -= usize::from(self.failed);
        self.registry.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_reapers_require_exit_confirmation_before_shutdown_succeeds() {
        let registry = ReaperRegistry::default();
        let mut completion = registry.register().unwrap();
        assert!(registry
            .wait(Duration::ZERO)
            .unwrap_err()
            .contains("Timed out"));
        assert!(
            registry.register().is_err(),
            "shutdown must close native spawn admission"
        );

        completion.confirm();
        drop(completion);

        registry.wait(Duration::ZERO).unwrap();
        assert!(
            registry.register().is_err(),
            "completed shutdown must remain sealed"
        );
    }

    #[test]
    fn a_failed_reap_recovers_only_after_its_own_exit_confirmation() {
        let registry = ReaperRegistry::default();
        let mut failed = registry.register().unwrap();
        let mut other = registry.register().unwrap();
        failed.fail();
        other.confirm();
        drop(other);
        assert!(registry.wait(Duration::ZERO).is_err());

        failed.confirm();
        drop(failed);

        registry.wait(Duration::ZERO).unwrap();
    }

    #[test]
    fn failed_or_abandoned_reapers_cannot_be_hidden_by_a_later_success() {
        for explicitly_failed in [false, true] {
            let registry = ReaperRegistry::default();
            let mut completion = registry.register().unwrap();
            if explicitly_failed {
                completion.fail();
            }
            drop(completion);
            let mut later = registry.register().unwrap();
            later.confirm();
            drop(later);

            assert!(registry
                .wait(Duration::ZERO)
                .unwrap_err()
                .contains("Could not confirm"));
        }
    }
}
