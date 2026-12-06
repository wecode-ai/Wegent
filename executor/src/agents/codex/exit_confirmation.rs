// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};

#[derive(Debug, Default)]
pub(super) struct PendingProcessExits(AtomicUsize);

impl PendingProcessExits {
    pub(super) fn is_confirmed(&self) -> bool {
        self.0.load(Ordering::Acquire) == 0
    }

    pub(super) fn error(self: &Arc<Self>, reason: impl Into<String>) -> AgentShutdownError {
        AgentShutdownError {
            reason: reason.into(),
            pending: Arc::clone(self),
        }
    }
}

/// Retains the exact outstanding trees after an initial shutdown attempt.
#[derive(Debug)]
pub struct AgentShutdownError {
    reason: String,
    pending: Arc<PendingProcessExits>,
}

impl AgentShutdownError {
    pub fn is_confirmed(&self) -> bool {
        self.pending.is_confirmed()
    }

    pub fn resolve(self, native_exit_confirmed: bool) -> Result<(), Self> {
        if native_exit_confirmed && self.is_confirmed() {
            Ok(())
        } else {
            Err(self)
        }
    }
}

impl std::fmt::Display for AgentShutdownError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.reason.fmt(formatter)
    }
}

#[derive(Default)]
struct ExitProofState {
    confirmed: bool,
    pending: Option<Arc<PendingProcessExits>>,
}

#[derive(Clone, Default)]
pub(super) struct ProcessExitProof(Arc<Mutex<ExitProofState>>);

impl ProcessExitProof {
    pub(super) fn track(&self, pending: &Arc<PendingProcessExits>) {
        let mut state = self.0.lock().unwrap();
        if !state.confirmed && state.pending.is_none() {
            pending.0.fetch_add(1, Ordering::AcqRel);
            state.pending = Some(Arc::clone(pending));
        }
    }

    pub(super) fn confirm(&self) {
        let mut state = self.0.lock().unwrap();
        state.confirmed = true;
        if let Some(pending) = state.pending.take() {
            pending.0.fetch_sub(1, Ordering::AcqRel);
        }
    }

    #[cfg(not(windows))]
    pub(super) fn is_tracked(&self) -> bool {
        self.0.lock().unwrap().pending.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_confirmation_recovers_only_the_same_process_tree() {
        let pending = Arc::new(PendingProcessExits::default());
        let old = ProcessExitProof::default();
        old.track(&pending);
        let failed_shutdown = pending.error("native exit is not confirmed");
        assert!(!failed_shutdown.is_confirmed());
        assert!(pending.error("initial failure").resolve(true).is_err());

        let replacement = ProcessExitProof::default();
        replacement.track(&pending);
        old.confirm();
        old.confirm();
        assert!(!failed_shutdown.is_confirmed());
        assert!(pending
            .error("another tree is pending")
            .resolve(true)
            .is_err());

        replacement.confirm();
        assert!(failed_shutdown.is_confirmed());
        assert!(pending.error("native exit failed").resolve(false).is_err());
        assert!(failed_shutdown.resolve(true).is_ok());
        old.track(&pending);
        assert!(pending.is_confirmed());
    }

    #[test]
    fn abandoning_exit_proof_does_not_release_an_unconfirmed_tree() {
        let pending = Arc::new(PendingProcessExits::default());
        let abandoned = ProcessExitProof::default();
        abandoned.track(&pending);
        drop(abandoned);
        let unrelated = ProcessExitProof::default();
        unrelated.track(&pending);
        unrelated.confirm();
        assert!(!pending.is_confirmed());
    }
}
