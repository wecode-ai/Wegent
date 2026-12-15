// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, Weak,
    },
    time::Instant,
};

use super::{
    exit_confirmation::PendingProcessExits, log_executor_event, stop_codex_app_server_process,
    AgentShutdownError, CodexAppServerSharedState, CODEX_APP_SERVER_EXECUTOR_SHUTDOWN,
};

pub(super) struct SharedCodexState {
    shutdown_requested: Arc<AtomicBool>,
    config_gate_preparing_waiters: AtomicUsize,
    inner: tokio::sync::Mutex<CodexAppServerSharedState>,
}

impl SharedCodexState {
    pub(super) fn new(state: CodexAppServerSharedState) -> SharedState {
        Arc::new(Self {
            shutdown_requested: Arc::clone(&state.executor_shutdown_requested),
            config_gate_preparing_waiters: AtomicUsize::new(0),
            inner: tokio::sync::Mutex::new(state),
        })
    }

    pub(super) fn begin_config_gate_preparing_wait(&self) {
        self.config_gate_preparing_waiters
            .fetch_add(1, Ordering::AcqRel);
    }

    pub(super) fn end_config_gate_preparing_wait(&self) {
        let previous = self
            .config_gate_preparing_waiters
            .fetch_sub(1, Ordering::AcqRel);
        debug_assert!(
            previous > 0,
            "config gate preparing waiter counter underflowed"
        );
    }

    pub(super) fn config_gate_preparing_waiters(&self) -> usize {
        self.config_gate_preparing_waiters.load(Ordering::Acquire)
    }

    pub(super) async fn lock(&self) -> tokio::sync::MutexGuard<'_, CodexAppServerSharedState> {
        self.inner.lock().await
    }

    pub(super) fn try_lock(
        &self,
    ) -> Result<tokio::sync::MutexGuard<'_, CodexAppServerSharedState>, tokio::sync::TryLockError>
    {
        self.inner.try_lock()
    }

    pub(super) fn shutdown_requested(&self) -> bool {
        self.shutdown_requested.load(Ordering::Acquire)
    }

    pub(super) fn shutdown_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.shutdown_requested)
    }

    #[cfg(test)]
    pub(super) fn request_shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::Release);
    }
}

pub(super) type SharedState = Arc<SharedCodexState>;
type WeakState = Weak<SharedCodexState>;

#[derive(Default)]
pub(super) struct CodexAppServerStates {
    pub(super) states: Mutex<HashMap<(String, Option<PathBuf>), SharedState>>,
    shutdown_requested: Arc<AtomicBool>,
    private_states: Arc<PrivateStates>,
    pending_process_exits: Arc<PendingProcessExits>,
}

impl CodexAppServerStates {
    pub(super) fn shutdown_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.shutdown_requested)
    }

    pub(super) fn state(&self, binary: &str, home: Option<PathBuf>) -> SharedState {
        self.states
            .lock()
            .expect("Codex app-server shared state registry should not be poisoned")
            .entry((binary.to_owned(), home))
            .or_insert_with(|| {
                SharedCodexState::new(CodexAppServerSharedState {
                    executor_shutdown_requested: Arc::clone(&self.shutdown_requested),
                    pending_process_exits: Arc::clone(&self.pending_process_exits),
                    private_states: Arc::clone(&self.private_states),
                    ..Default::default()
                })
            })
            .clone()
    }

    pub(super) async fn terminate(&self, deadline: Instant) -> Result<usize, AgentShutdownError> {
        let mut states = {
            let states = self
                .states
                .lock()
                .expect("Codex app-server shared state registry should not be poisoned");
            // Close admission before taking the snapshot under the registration lock.
            // New states share this flag; admitted startups retain their state lock.
            self.shutdown_requested.store(true, Ordering::Release);
            states.values().cloned().collect::<Vec<_>>()
        };
        states.extend(self.private_states.snapshot());
        let deadline = tokio::time::Instant::from_std(deadline);
        let results = futures_util::future::join_all(states.into_iter().map(|state| async move {
            tokio::time::timeout_at(deadline, async {
                let mut state = state.lock().await;
                stop_codex_app_server_process(&mut state, Some(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN))
                    .await
            })
            .await
        }))
        .await;
        let terminated = results
            .iter()
            .filter(|result| matches!(result, Ok(true)))
            .count();
        if terminated > 0 {
            log_executor_event(
                "codex app-server processes terminated",
                &[("count", terminated.to_string())],
            );
        }
        if results.iter().any(Result::is_err) || !self.pending_process_exits.is_confirmed() {
            return Err(self
                .pending_process_exits
                .error("Could not confirm that all Codex app-server processes exited"));
        }
        Ok(terminated)
    }
}

#[derive(Default)]
pub(super) struct PrivateStates(Mutex<PrivateStateEntries>);

#[derive(Default)]
struct PrivateStateEntries {
    next_id: u64,
    states: BTreeMap<u64, WeakState>,
}

impl PrivateStates {
    pub(super) fn register(self: &Arc<Self>, mut state: CodexAppServerSharedState) -> SharedState {
        let mut registry = self.0.lock().unwrap();
        registry.next_id += 1;
        let id = registry.next_id;
        state._private_registration = Some(PrivateStateRegistration {
            id,
            registry: Arc::clone(self),
        });
        let state = SharedCodexState::new(state);
        registry.states.insert(id, Arc::downgrade(&state));
        state
    }

    fn snapshot(&self) -> Vec<SharedState> {
        self.0
            .lock()
            .unwrap()
            .states
            .values()
            .filter_map(Weak::upgrade)
            .collect()
    }
}

pub(super) struct PrivateStateRegistration {
    id: u64,
    registry: Arc<PrivateStates>,
}

impl Drop for PrivateStateRegistration {
    fn drop(&mut self) {
        self.registry.0.lock().unwrap().states.remove(&self.id);
    }
}

impl CodexAppServerSharedState {
    pub(super) fn ensure_process_start_allowed(&self) -> Result<(), String> {
        if self.executor_shutdown_requested.load(Ordering::Acquire) {
            return Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completed_private_turns_release_their_registration() {
        let registry = Arc::new(PrivateStates::default());
        let state = registry.register(CodexAppServerSharedState::default());
        let observer = Arc::downgrade(&state);
        assert_eq!(registry.snapshot().len(), 1);

        drop(state);

        assert!(observer.upgrade().is_none());
        assert!(registry.snapshot().is_empty());
        assert!(registry.0.lock().unwrap().states.is_empty());
    }
}
