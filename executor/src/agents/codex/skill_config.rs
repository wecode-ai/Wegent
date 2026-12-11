// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

struct SkillConfigurationUpdate<'a> {
    _activation: &'a tokio::sync::RwLockWriteGuard<'static, ()>,
    completed: bool,
}

impl Drop for SkillConfigurationUpdate<'_> {
    fn drop(&mut self) {
        if !self.completed {
            crate::services::capability_activation::mark_changed();
        }
    }
}

impl CodexAppServerClient {
    pub(crate) async fn write_skill_configuration(
        &self,
        params: Value,
        activation: &tokio::sync::RwLockWriteGuard<'static, ()>,
    ) -> Result<Value, String> {
        // A cancelled write may already have reached disk before its reply.
        let mut update = SkillConfigurationUpdate {
            _activation: activation,
            completed: false,
        };
        let response = self.request("skills/config/write", params).await?;
        self.reload_user_skills()
            .await
            .map_err(|error| format!("failed to reload skill configuration: {error}"))?;
        update.completed = true;
        Ok(response)
    }

    pub(crate) async fn reload_user_skills(&self) -> Result<(), String> {
        let timeout_seconds = codex_rpc_timeout_seconds();
        let shutdown_requested = self.state.shutdown_flag();
        let params = json!({"edits": [], "reloadUserConfig": true});
        let deadline = Instant::now() + Duration::from_secs(timeout_seconds);
        with_rpc_timeout_or_shutdown(
            "config/batchWrite",
            timeout_seconds,
            &shutdown_requested,
            async {
                let (request_id, handle, response_rx, _config_read_guard) = self
                    .prepare_request_with_process_and_guard(
                        false,
                        None,
                        "config/batchWrite",
                        &params,
                    )
                    .await?;
                let _pending = PendingCodexRequest::new(request_id, handle.clone());
                Self::send_request_and_wait_inner(
                    "config/batchWrite",
                    params,
                    request_id,
                    handle,
                    response_rx,
                    None,
                    deadline,
                )
                .await
            },
        )
        .await?;
        Ok(())
    }
}

pub(super) fn registered_clients() -> Vec<CodexAppServerClient> {
    let states = shared_codex_app_server_states()
        .states
        .lock()
        .expect("Codex app-server shared state registry should not be poisoned");
    states
        .iter()
        .map(|((binary, home), state)| CodexAppServerClient {
            binary: binary.clone(),
            home: home.clone(),
            state: state.clone(),
        })
        .collect::<Vec<_>>()
}

/// Refresh only running processes belonging to this published capability Home.
/// Native reload updates loaded threads' user layers for their next turn.
pub(crate) async fn reload_skill_configuration(home: &Path) -> Result<usize, String> {
    let clients = registered_clients();
    let mut refreshed = 0;
    for client in clients {
        let state = client.state.lock().await;
        let process_home = state
            .process_environment
            .get(CODEX_HOME_ENV)
            .or_else(|| state.process_environment.get(WEGENT_CODEX_HOME_ENV));
        if state.process.is_none() || process_home.map(Path::new) != Some(home) {
            continue;
        }
        drop(state);
        client.reload_user_skills().await?;
        refreshed += 1;
    }
    Ok(refreshed)
}

#[cfg(all(test, unix))]
#[path = "skill_config_tests.rs"]
mod tests;
