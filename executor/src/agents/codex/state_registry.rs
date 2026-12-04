// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{atomic::AtomicBool, atomic::Ordering, Arc, Mutex},
};

use super::{
    log_executor_event, stop_codex_app_server_process, CodexAppServerSharedState,
    CODEX_APP_SERVER_EXECUTOR_SHUTDOWN,
};

type SharedState = Arc<tokio::sync::Mutex<CodexAppServerSharedState>>;

#[derive(Default)]
pub(super) struct CodexAppServerStates {
    pub(super) states: Mutex<HashMap<(String, Option<PathBuf>), SharedState>>,
    shutdown_requested: Arc<AtomicBool>,
}

impl CodexAppServerStates {
    pub(super) fn state(&self, binary: &str, home: Option<PathBuf>) -> SharedState {
        self.states
            .lock()
            .expect("Codex app-server shared state registry should not be poisoned")
            .entry((binary.to_owned(), home))
            .or_insert_with(|| {
                Arc::new(tokio::sync::Mutex::new(CodexAppServerSharedState {
                    executor_shutdown_requested: Arc::clone(&self.shutdown_requested),
                    ..Default::default()
                }))
            })
            .clone()
    }

    pub(super) async fn terminate(&self) -> Result<usize, String> {
        let states = {
            let states = self
                .states
                .lock()
                .expect("Codex app-server shared state registry should not be poisoned");
            // Close admission before taking the snapshot under the registration lock.
            // New states share this flag; admitted startups retain their state lock.
            self.shutdown_requested.store(true, Ordering::Release);
            states.values().cloned().collect::<Vec<_>>()
        };
        let results = futures_util::future::join_all(states.into_iter().map(|state| async move {
            let mut state = state.lock().await;
            let stopped = stop_codex_app_server_process(&mut state, None).await;
            (stopped, state.unconfirmed_process_exit)
        }))
        .await;
        let terminated = results.iter().filter(|(stopped, _)| *stopped).count();
        if terminated > 0 {
            log_executor_event(
                "codex app-server processes terminated",
                &[("count", terminated.to_string())],
            );
        }
        if results.iter().any(|(_, unconfirmed)| *unconfirmed) {
            return Err("Could not confirm that all Codex app-server processes exited".into());
        }
        Ok(terminated)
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
