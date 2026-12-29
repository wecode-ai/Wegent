// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use tokio::io::{AsyncBufReadExt, BufReader};

// A queued fork carries only a lookup hint. The owning executor resolves it at launch.
pub(super) const SIDE_PARENT: &str = "sideParentAddress";

impl RuntimeWorkRpcHandler {
    // Before the first prompt reaches ACP, a retry must replay the selected input.
    // A retry stores just the original turn ID, even if the selected turn was itself a retry.
    pub(super) fn prepare_pending_side_input(
        &self,
        task_id: &str,
        request: &mut ExecutionRequest,
        payload: &Value,
    ) -> Result<Option<String>, AppIpcError> {
        let missing = || {
            AppIpcError::new(
                "missing_side_question",
                "The selected side question is unavailable.",
            )
        };
        let Some(turn) = tasks::retry_source_turn_id(payload) else {
            if request
                .extra
                .get("client_user_message_id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("runtime-retry-continuation-"))
            {
                return Err(missing());
            }
            return Ok(None);
        };
        let original = self
            .store
            .pending_side_input(task_id, &turn)
            .ok_or_else(missing)?;
        let source = original["turnId"].as_str().ok_or_else(missing)?;
        request.prompt = json!(original["content"].as_str().ok_or_else(missing)?);
        request.extra.remove("attachments");
        if let Some(attachments) = original.get("attachments") {
            request
                .extra
                .insert("attachments".into(), attachments.clone());
        }
        Ok(Some(source.to_owned()))
    }

    // Resolve the native session locally. Recheck the same binding when a queued turn starts.
    pub(super) fn antigravity_side_source(
        &self,
        address: &Value,
        child_id: &str,
        request: &ExecutionRequest,
        instance: &str,
        revision: &str,
    ) -> Result<(SideSourceThread, Option<String>), AppIpcError> {
        let unavailable = || {
            AppIpcError::new(
                "side_source_unavailable",
                "Open an Antigravity conversation with the same profile to start a side chat.",
            )
        };
        let device = address.get("deviceId").or_else(|| address.get("device_id"));
        let task = runtime_task_id(address).ok_or_else(unavailable)?;
        if device.and_then(Value::as_str) != Some(self.device_id.as_str())
            || task == child_id
            || crate::workbench_control::restricted_request(request)
            || !matches!(
                instance,
                acp_providers::ANTIGRAVITY_ID | acp_providers::app_key::ID
            )
            || revision == providers::antigravity::catalog::MANAGED_REVISION
        {
            return Err(unavailable());
        }
        let enrollment = self
            .store
            .sync_enrollment(&task)
            .map_err(|_| unavailable())?;
        let generation = {
            let current = self.portable_scope.lock().map_err(|_| unavailable())?;
            if enrollment
                .as_ref()
                .is_some_and(|scope| current.as_ref().map(|(account, _)| account) != Some(scope))
            {
                return Err(unavailable());
            }
            current.as_ref().map(|(_, generation)| generation.clone())
        };
        self.store
            .read_retained_task(&task, |parent| {
                let handle = &parent.runtime_handle;
                if parent.runtime != "acp"
                    || parent.status == "archived"
                    || !turns::personal_runtime_handle_scope(handle)
                    || handle["providerInstanceId"] != instance
                    || handle["providerRevision"] != revision
                    || parent.workspace_path.trim().is_empty()
                    || request.cwd().is_some_and(|cwd| {
                        normalize_workspace_path(cwd)
                            != normalize_workspace_path(&parent.workspace_path)
                    })
                {
                    return Err(unavailable());
                }
                let thread_id = providers::stored_session_id(parent)
                    .filter(|id| !id.is_empty() && id.trim() == *id)
                    .ok_or_else(|| {
                        AppIpcError::new(
                            "side_source_not_ready",
                            "The Antigravity session is not ready yet.",
                        )
                    })?;
                Ok((
                    SideSourceThread {
                        thread_id: thread_id.to_owned(),
                        thread_path: None,
                        workspace_path: parent.workspace_path.clone(),
                    },
                    generation,
                ))
            })
            .ok_or_else(unavailable)?
    }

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
