// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::util::runtime_task_id;

use super::super::native_sessions::personal_session;

fn stale() -> AppIpcError {
    AppIpcError::new(
        "acp_config_changed",
        "Reopen ACP session settings after the current turn",
    )
}

impl RuntimeWorkRpcHandler {
    // Resumable sessions need not have a running agent between prompts. Store
    // explicit changes with the native binding and validate them again on resume.
    pub(in crate::runtime_work::handler) fn acp_config_rpc(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let id =
            runtime_task_id(&payload).ok_or_else(|| AppIpcError::bad_request("Missing task"))?;
        if payload["deviceId"] != self.device_id {
            return Err(stale());
        }
        self.acp_session_scope(&id)?;
        if payload.get("changes").is_none() {
            return self.store.read_task(&id, |task| {
                if !personal_session(task) { return Err(stale()); }
                let session = &task.runtime_handle["executorSession"];
                Ok(json!({
                    "revision":session["configRevision"].as_str().or_else(|| session["turnGeneration"].as_str()),
                    "options":session["config"],
                    "pending":session["pendingConfig"]
                }))
            }).ok_or_else(stale)?;
        }
        let changes = payload["changes"].as_object().ok_or_else(stale)?;
        let expected = payload["revision"].as_str().ok_or_else(stale)?;
        if self.is_active_local_task(&id) {
            return Err(stale());
        }
        let revision = uuid::Uuid::new_v4().to_string();
        let mut updated = Value::Null;
        self.store
            .update_task_metadata_when(
                &id,
                |task| {
                    let session = &task.runtime_handle["executorSession"];
                    personal_session(task)
                        && task.status != "running"
                        && session["sessionId"].is_string()
                        && session["configRevision"]
                            .as_str()
                            .or_else(|| session["turnGeneration"].as_str())
                            == Some(expected)
                        && changes.iter().all(|(key, value)| {
                            wegent_acp_harness::valid_config_value(&session["config"][key], value)
                        })
                },
                |task| {
                    let session = &mut task.runtime_handle["executorSession"];
                    session["pendingConfig"] = json!(changes);
                    session["configRevision"] = json!(revision);
                    updated =
                        json!({"revision":revision,"options":session["config"],"pending":changes});
                },
            )
            .map_err(|_| {
                AppIpcError::new(
                    "runtime_storage_unavailable",
                    "Could not store session settings",
                )
            })?
            .ok_or_else(stale)?;
        Ok(updated)
    }

    // A rejected option must not poison subsequent turns or discard a
    // non-resumable native conversation. Publish the agent's actual state.
    pub(super) fn recover_acp_config(&self, id: &str, execution_id: u64, session: &AcpSession) {
        let options = session.configuration();
        self.with_current_local_task_execution(id, execution_id, || {
            self.store.update_task_metadata(id, |task| {
                let binding = &mut task.runtime_handle["executorSession"];
                if binding["sessionId"] == session.session_id() {
                    binding["config"] = options.clone();
                    binding["configRevision"] = json!(uuid::Uuid::new_v4().to_string());
                    if let Some(fields) = binding.as_object_mut() {
                        fields.remove("pendingConfig");
                    }
                }
            });
        });
    }

    pub(super) fn pending_acp_config(&self, task_id: &str, session_id: &str) -> Option<Value> {
        self.store
            .read_loaded_task(task_id, |task| {
                let session = &task.runtime_handle["executorSession"];
                if session.get("pendingConfig").is_some()
                    && session["sessionId"] == session_id
                    && personal_session(task)
                {
                    session.get("pendingConfig").cloned()
                } else {
                    None
                }
            })
            .flatten()
    }
}
