// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct ReaperRegistry {
    state: Mutex<ReaperState>,
    changed: Condvar,
}

#[derive(Default)]
struct ReaperState {
    pending: usize,
    unconfirmed: bool,
}

pub(super) struct ReapCompletion<'a> {
    registry: &'a ReaperRegistry,
    confirmed: bool,
}

impl ReaperRegistry {
    pub(super) fn register(&self) -> ReapCompletion<'_> {
        self.state.lock().unwrap().pending += 1;
        ReapCompletion {
            registry: self,
            confirmed: false,
        }
    }

    pub(super) fn wait(&self, budget: Duration) -> Result<(), String> {
        let deadline = Instant::now() + budget;
        let mut state = self.state.lock().unwrap();
        loop {
            if state.unconfirmed {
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
        self.confirmed = true;
    }

    pub(super) fn fail(&self) {
        self.registry.state.lock().unwrap().unconfirmed = true;
        self.registry.changed.notify_all();
    }
}

impl Drop for ReapCompletion<'_> {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock().unwrap();
        state.pending -= 1;
        state.unconfirmed |= !self.confirmed;
        self.registry.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_reapers_require_exit_confirmation_before_shutdown_succeeds() {
        let registry = ReaperRegistry::default();
        let mut completion = registry.register();
        assert!(registry
            .wait(Duration::ZERO)
            .unwrap_err()
            .contains("Timed out"));

        completion.confirm();
        drop(completion);

        registry.wait(Duration::ZERO).unwrap();
    }

    #[test]
    fn failed_or_abandoned_reapers_cannot_be_hidden_by_a_later_success() {
        for explicitly_failed in [false, true] {
            let registry = ReaperRegistry::default();
            let mut completion = registry.register();
            if explicitly_failed {
                completion.fail();
                completion.confirm();
            }
            drop(completion);
            let mut later = registry.register();
            later.confirm();
            drop(later);

            assert!(registry
                .wait(Duration::ZERO)
                .unwrap_err()
                .contains("Could not confirm"));
        }
    }
}
