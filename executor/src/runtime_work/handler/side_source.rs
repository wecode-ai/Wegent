// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use tokio::io::{AsyncBufReadExt, BufReader};

// A queued fork carries only a lookup hint. The owning executor resolves it at launch.
pub(super) const SIDE_PARENT: &str = "sideParentAddress";

impl RuntimeWorkRpcHandler {
    pub(super) fn bind_side_parent(&self, request: &mut ExecutionRequest, payload: &Value) {
        let Some(address) = side_source_address(payload) else {
            return;
        };
        let device = address.get("deviceId").or_else(|| address.get("device_id"));
        if request.ephemeral && device.and_then(Value::as_str) == Some(self.device_id.as_str()) {
            if let Some(task) = runtime_task_id(address) {
                request.extra.insert(
                    SIDE_PARENT.into(),
                    json!({"deviceId":self.device_id,"taskId":task}),
                );
            }
        }
    }

    pub(super) fn take_side_parent(&self, turn: &mut SpawnTurnRequest) -> Option<String> {
        let thread_id = turn.fork_thread_id.as_deref()?;
        let request = &mut turn.request;
        let address = request.extra.remove(SIDE_PARENT)?;
        if !request.ephemeral
            || crate::workbench_control::restricted_request(request)
            || address["deviceId"] != self.device_id
        {
            return None;
        }
        let task_id = address["taskId"].as_str()?;
        let workspace = request.cwd()?;
        self.store.read_retained_task(task_id, |parent| {
            (parent.local_task_id != turn.local_task_id
                && is_codex_runtime(&parent.runtime)
                && runtime_session_id_from_link(parent).as_deref() == Some(thread_id)
                && normalize_workspace_path(&parent.workspace_path)
                    == normalize_workspace_path(workspace))
            .then(|| {
                crate::workbench_control::conversation_id(&self.device_id, &parent.local_task_id)
            })
        })?
    }

    pub(super) async fn prepare_side_source(
        &self,
        source: &mut SideSourceThread,
    ) -> Result<(), AppIpcError> {
        self.wait_for_running_side_source_turn(&source.thread_id)
            .await;
        let started = Instant::now();
        log_executor_event(
            "runtime side source persistence awaiting",
            &[("thread_id", source.thread_id.clone())],
        );
        tokio::time::timeout(
            Duration::from_secs(30),
            self.wait_for_side_source_rollout(source),
        )
        .await
        .map_err(|_| {
            AppIpcError::new(
                "side_source_not_ready",
                format!(
                    "Source thread {} did not persist its session metadata",
                    source.thread_id
                ),
            )
        })??;
        log_executor_event(
            "runtime side source persistence ready",
            &[
                ("thread_id", source.thread_id.clone()),
                ("elapsed_ms", started.elapsed().as_millis().to_string()),
            ],
        );
        Ok(())
    }

    async fn wait_for_side_source_rollout(
        &self,
        source: &mut SideSourceThread,
    ) -> Result<(), AppIpcError> {
        loop {
            if source.thread_path.is_none() {
                let response =
                    read_codex_thread_metadata(&self.codex_app_server, &source.thread_id)
                        .await
                        .map_err(|error| AppIpcError::new("side_source_not_ready", error))?;
                let thread = response
                    .get("thread")
                    .filter(|thread| {
                        string_field(thread, "id").as_deref() == Some(source.thread_id.as_str())
                    })
                    .ok_or_else(|| {
                        AppIpcError::new(
                            "side_source_not_ready",
                            "thread/read returned metadata for a different or missing source thread",
                        )
                    })?;
                source.thread_path =
                    string_field(thread, "path").filter(|path| !path.trim().is_empty());
            }
            if let Some(path) = source.thread_path.as_deref() {
                if rollout_metadata_ready(Path::new(path), &source.thread_id).await? {
                    return Ok(());
                }
            }
            sleep(Duration::from_millis(ACTIVE_CODEX_TURN_WAIT_MS)).await;
        }
    }
}

async fn rollout_metadata_ready(path: &Path, thread_id: &str) -> Result<bool, AppIpcError> {
    let error = |message| {
        AppIpcError::new(
            "side_source_not_ready",
            format!(
                "Cannot read source thread {thread_id} at {}: {message}",
                path.display()
            ),
        )
    };
    let file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(failure) => return Err(error(failure.to_string())),
    };
    let mut line = Vec::new();
    BufReader::new(file)
        .read_until(b'\n', &mut line)
        .await
        .map_err(|failure| error(failure.to_string()))?;
    if !line.ends_with(b"\n") {
        return Ok(false);
    }
    let metadata: Value =
        serde_json::from_slice(&line).map_err(|failure| error(failure.to_string()))?;
    if metadata["type"] != "session_meta" || metadata["payload"]["id"] != thread_id {
        return Err(error(
            "session metadata does not match the source thread".to_owned(),
        ));
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
