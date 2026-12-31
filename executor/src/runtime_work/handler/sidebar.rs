// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;

use crate::local::app_ipc::AppIpcError;

use super::{
    activate_codex_global_project, bool_field, log_executor_event,
    migrate_codex_global_thread_keys, migrate_codex_global_thread_keys_batch,
    reorder_codex_global_project_thread, reorder_codex_global_projects,
    set_codex_global_project_appearance, set_codex_global_project_pinned,
    set_codex_global_thread_pinned_with_cleanup, sidebar_mutation_response, string_field,
    sync_codex_global_remote_projects, workspace_path, CodexGlobalRemoteProject,
    RemoteProjectsSyncOptions, RuntimeTaskLink, RuntimeWorkRpcHandler, RuntimeWorkStore,
};

static SIDEBAR_KEY_MIGRATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(in crate::runtime_work::handler) fn sidebar_task_id(link: &RuntimeTaskLink) -> Option<&str> {
    link.thread_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or_else(|| {
            let local_task_id = link.local_task_id.trim();
            (!local_task_id.is_empty()).then_some(local_task_id)
        })
}

fn collect_sidebar_key_candidates(
    local_task_id: &str,
    candidate_keys: &[Option<&str>],
) -> Vec<String> {
    let mut keys = Vec::with_capacity(candidate_keys.len() + 1);
    let trimmed_local = local_task_id.trim();
    if !trimmed_local.is_empty() {
        keys.push(trimmed_local.to_owned());
    }
    for key in candidate_keys.iter().flatten() {
        let trimmed = key.trim();
        if !trimmed.is_empty() && !keys.iter().any(|existing| existing == trimmed) {
            keys.push(trimmed.to_owned());
        }
    }
    keys
}

pub(in crate::runtime_work::handler) fn reconcile_sidebar_task_keys_for_store(
    store: &RuntimeWorkStore,
    local_task_id: &str,
    candidate_keys: &[Option<&str>],
) {
    let keys = collect_sidebar_key_candidates(local_task_id, candidate_keys);
    if keys.len() < 2 {
        return;
    }
    reconcile_sidebar_task_keys_owned(store, local_task_id, &keys);
}

fn reconcile_sidebar_task_keys_owned(
    store: &RuntimeWorkStore,
    local_task_id: &str,
    candidate_keys: &[String],
) {
    // Serialize all sidebar key transitions and re-read the store's current
    // authoritative identity under the lock so a delayed forward migration
    // cannot overwrite a failure/cancel/recovery cleanup back to a dead thread.
    let _guard = SIDEBAR_KEY_MIGRATION_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((canonical_local_id, current_thread_id)) =
        store.resolve_sidebar_task_identity(local_task_id)
    else {
        return;
    };
    let target_key = current_thread_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            let local_id = canonical_local_id.trim();
            (!local_id.is_empty()).then(|| local_id.to_owned())
        });
    let Some(target_key) = target_key else {
        return;
    };
    let mut from_keys: Vec<&str> = Vec::with_capacity(candidate_keys.len() + 1);
    let canonical_trimmed = canonical_local_id.trim();
    if !canonical_trimmed.is_empty() && canonical_trimmed != target_key {
        from_keys.push(canonical_trimmed);
    }
    for key in candidate_keys {
        let trimmed = key.as_str();
        if trimmed != target_key && !from_keys.contains(&trimmed) {
            from_keys.push(trimmed);
        }
    }
    if from_keys.is_empty() {
        return;
    }
    if let Err(error) = migrate_codex_global_thread_keys(&from_keys, &target_key) {
        log_executor_event(
            "sidebar task key migration failed",
            &[
                ("from_keys", from_keys.join(",")),
                ("to_key", target_key),
                ("error", error),
            ],
        );
    }
}

pub(super) fn apply_sidebar_task_pin(
    link: &mut RuntimeTaskLink,
    mut pinned_thread_order: impl FnMut(&str) -> Option<usize>,
) {
    if let Some(task_id) = sidebar_task_id(link) {
        link.pinned_order = pinned_thread_order(task_id).or_else(|| {
            let local_id = link.local_task_id.trim();
            (!local_id.is_empty() && local_id != task_id)
                .then(|| pinned_thread_order(local_id))
                .flatten()
        });
        link.pinned = link.pinned_order.is_some();
    }
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn reconcile_sidebar_task_keys_batch(
        &self,
        entries: &[(String, String)],
    ) {
        if entries.is_empty() {
            return;
        }
        let _guard = SIDEBAR_KEY_MIGRATION_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let task_ids: Vec<&str> = entries
            .iter()
            .map(|(task_id, _)| task_id.as_str())
            .collect();
        let identities = self.store.resolve_sidebar_task_identities(&task_ids);
        let mut remaps: Vec<(String, String)> = Vec::with_capacity(entries.len() * 2);
        for ((local_task_id, cleared_thread), identity) in entries.iter().zip(identities) {
            let Some((canonical_local_id, current_thread_id)) = identity else {
                continue;
            };
            let target_key = current_thread_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    let local_id = canonical_local_id.trim();
                    (!local_id.is_empty()).then(|| local_id.to_owned())
                });
            let Some(target_key) = target_key else {
                continue;
            };
            for candidate in [
                cleared_thread.trim(),
                local_task_id.trim(),
                canonical_local_id.trim(),
            ] {
                if !candidate.is_empty() && candidate != target_key {
                    remaps.push((candidate.to_owned(), target_key.clone()));
                }
            }
        }
        if remaps.is_empty() {
            return;
        }
        if let Err(error) = migrate_codex_global_thread_keys_batch(&remaps) {
            log_executor_event(
                "sidebar task batch key migration failed",
                &[("count", remaps.len().to_string()), ("error", error)],
            );
        }
    }

    pub(in crate::runtime_work::handler) fn schedule_sidebar_task_key_reconcile(
        &self,
        local_task_id: &str,
        candidate_keys: &[Option<&str>],
    ) {
        self.schedule_sidebar_task_key_reconcile_then(local_task_id, candidate_keys, || ());
    }

    pub(in crate::runtime_work::handler) fn schedule_sidebar_task_key_reconcile_then(
        &self,
        local_task_id: &str,
        candidate_keys: &[Option<&str>],
        after: impl FnOnce() + Send + 'static,
    ) {
        let keys = collect_sidebar_key_candidates(local_task_id, candidate_keys);
        if keys.len() < 2 {
            after();
            return;
        }
        let store = self.store.clone();
        let owned_local_task_id = local_task_id.to_owned();
        let run = move || {
            reconcile_sidebar_task_keys_owned(&store, &owned_local_task_id, &keys);
            after();
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                handle.spawn_blocking(run);
                return;
            }
        }
        run();
    }

    pub(super) async fn reorder_sidebar_projects(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let before_project_key = string_field(&payload, "beforeProjectKey")
            .or_else(|| string_field(&payload, "before_project_key"));
        let insert_at_end = bool_field(&payload, "insertAtEnd")
            .or_else(|| bool_field(&payload, "insert_at_end"))
            .unwrap_or(false);
        reorder_codex_global_projects(&project_key, before_project_key.as_deref(), insert_at_end)
            .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) async fn pin_sidebar_project(&self, payload: Value) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let pinned = bool_field(&payload, "pinned")
            .ok_or_else(|| AppIpcError::new("bad_request", "pinned is required"))?;
        let before_project_key = string_field(&payload, "beforeProjectKey")
            .or_else(|| string_field(&payload, "before_project_key"));
        set_codex_global_project_pinned(&project_key, pinned, before_project_key.as_deref())
            .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) async fn set_sidebar_project_appearance(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let appearance = payload.get("appearance").cloned().filter(Value::is_object);
        set_codex_global_project_appearance(&project_key, appearance)
            .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) async fn sync_sidebar_remote_projects(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let items = payload
            .get("projects")
            .and_then(Value::as_array)
            .ok_or_else(|| AppIpcError::new("bad_request", "projects is required"))?;
        let projects = items
            .iter()
            .map(|item| {
                Ok(CodexGlobalRemoteProject {
                    id: string_field(item, "id").ok_or_else(|| {
                        AppIpcError::new("bad_request", "remote project id is required")
                    })?,
                    host_id: string_field(item, "hostId")
                        .or_else(|| string_field(item, "host_id"))
                        .ok_or_else(|| {
                            AppIpcError::new("bad_request", "remote project hostId is required")
                        })?,
                    remote_path: string_field(item, "remotePath")
                        .or_else(|| string_field(item, "remote_path"))
                        .ok_or_else(|| {
                            AppIpcError::new("bad_request", "remote project remotePath is required")
                        })?,
                    label: string_field(item, "label"),
                    project_key: string_field(item, "projectKey"),
                    roots: item
                        .get("roots")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                    default_project_space: item
                        .get("defaultProjectSpace")
                        .filter(|value| !value.is_null())
                        .cloned(),
                    ai_settings: item
                        .get("aiSettings")
                        .filter(|value| !value.is_null())
                        .cloned(),
                    account_scope: item
                        .get("accountScope")
                        .or_else(|| item.get("account_scope"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned),
                })
            })
            .collect::<Result<Vec<_>, AppIpcError>>()?;
        let parse_host_id_list = |value: &Value, field: &str| -> Result<Vec<String>, AppIpcError> {
            let items = value.as_array().ok_or_else(|| {
                AppIpcError::new("bad_request", format!("{field} must be an array"))
            })?;
            items
                .iter()
                .map(|item| {
                    item.as_str()
                        .map(str::trim)
                        .filter(|host_id| !host_id.is_empty())
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            AppIpcError::new(
                                "bad_request",
                                format!("{field} items must be non-empty strings"),
                            )
                        })
                })
                .collect::<Result<Vec<_>, AppIpcError>>()
        };
        let account_scope = payload
            .get("accountScope")
            .or_else(|| payload.get("account_scope"))
            .filter(|value| !value.is_null())
            .map(|value| {
                value
                    .as_str()
                    .map(str::trim)
                    .filter(|scope| !scope.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "accountScope must be a non-empty string")
                    })
            })
            .transpose()?;
        let retained_host_ids = payload
            .get("retainedHostIds")
            .or_else(|| payload.get("retained_host_ids"))
            .filter(|value| !value.is_null())
            .map(|value| parse_host_id_list(value, "retainedHostIds"))
            .transpose()?;
        let removed_host_ids = payload
            .get("removedHostIds")
            .or_else(|| payload.get("removed_host_ids"))
            .filter(|value| !value.is_null())
            .map(|value| parse_host_id_list(value, "removedHostIds"))
            .transpose()?
            .unwrap_or_default();
        let incremental = payload
            .get("incremental")
            .filter(|value| !value.is_null())
            .map(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| AppIpcError::new("bad_request", "incremental must be a boolean"))
            })
            .transpose()?
            .unwrap_or(false);
        let removed_project_ids = payload
            .get("removedProjectIds")
            .or_else(|| payload.get("removed_project_ids"))
            .filter(|value| !value.is_null())
            .map(|value| parse_host_id_list(value, "removedProjectIds"))
            .transpose()?
            .unwrap_or_default();
        sync_codex_global_remote_projects(
            &projects,
            RemoteProjectsSyncOptions {
                account_scope: account_scope.as_deref(),
                retained_host_ids: retained_host_ids.as_deref(),
                removed_host_ids: &removed_host_ids,
                incremental,
                removed_project_ids: &removed_project_ids,
            },
        )
        .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) async fn activate_sidebar_project(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let remote_host_id = string_field(&payload, "remoteHostId")
            .or_else(|| string_field(&payload, "remote_host_id"));
        activate_codex_global_project(&project_key, &workspace_path, remote_host_id.as_deref())
            .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) async fn reorder_sidebar_project_task(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let thread_id = self.resolve_sidebar_thread_id(
            string_field(&payload, "threadId")
                .or_else(|| string_field(&payload, "thread_id"))
                .ok_or_else(|| AppIpcError::new("bad_request", "threadId is required"))?,
        );
        let before_thread_id = string_field(&payload, "beforeThreadId")
            .or_else(|| string_field(&payload, "before_thread_id"))
            .map(|thread_id| self.resolve_sidebar_thread_id(thread_id));
        let insert_at_end = bool_field(&payload, "insertAtEnd")
            .or_else(|| bool_field(&payload, "insert_at_end"))
            .unwrap_or(false);
        reorder_codex_global_project_thread(
            &project_key,
            &thread_id,
            before_thread_id.as_deref(),
            insert_at_end,
        )
        .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) async fn pin_sidebar_task(&self, payload: Value) -> Result<Value, AppIpcError> {
        let raw_thread_id = string_field(&payload, "threadId")
            .or_else(|| string_field(&payload, "thread_id"))
            .ok_or_else(|| AppIpcError::new("bad_request", "threadId is required"))?;
        let (thread_id, legacy_local_id) = self.resolve_sidebar_pin_targets(raw_thread_id);
        let pinned = bool_field(&payload, "pinned")
            .ok_or_else(|| AppIpcError::new("bad_request", "pinned is required"))?;
        let before_thread_id = string_field(&payload, "beforeThreadId")
            .or_else(|| string_field(&payload, "before_thread_id"))
            .map(|thread_id| self.resolve_sidebar_thread_id(thread_id));
        let also_unpin = (!pinned).then_some(legacy_local_id).flatten();
        tokio::task::spawn_blocking(move || {
            set_codex_global_thread_pinned_with_cleanup(
                &thread_id,
                pinned,
                before_thread_id.as_deref(),
                also_unpin.as_deref(),
            )
        })
        .await
        .map_err(|error| AppIpcError::new("codex_global_state_error", error.to_string()))?
        .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    fn resolve_sidebar_pin_targets(&self, raw_thread_id: String) -> (String, Option<String>) {
        match self.store.resolve_sidebar_task_identity(&raw_thread_id) {
            Some((local_id, Some(provider_thread_id))) if !provider_thread_id.trim().is_empty() => {
                let resolved = provider_thread_id.trim().to_owned();
                let legacy = (local_id != resolved).then_some(local_id);
                (resolved, legacy)
            }
            Some((local_id, _)) if !local_id.trim().is_empty() => (local_id, None),
            _ => (raw_thread_id, None),
        }
    }

    pub(super) fn resolve_sidebar_thread_id(&self, thread_id: String) -> String {
        self.resolve_sidebar_pin_targets(thread_id).0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::{CodexAppServerTurn, CodexResponseValueOrigin};
    use crate::runtime_work::handler::execution_control::CodexTaskCompletion;
    use crate::runtime_work::handler::handoff::{parse_handoff_target, HandoffPreparation};
    use crate::runtime_work::handler::{
        normalize_workspace_path, CodexGlobalProjectIndex, ExecutionRequest,
    };
    use crate::runtime_work::store::HandoffExecutionState;
    use rusqlite::{params, Connection};
    use serde_json::json;
    use std::fs;
    use tokio::sync::oneshot;
    use wegent_execution_contracts::ExecutionOutcome;

    async fn wait_for_pinned_key(key: &str, expected: Option<usize>) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            if CodexGlobalProjectIndex::load().pinned_thread_order(key) == expected {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for pinned key {key} to reach {expected:?}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    async fn prepare_codex_handoff_for_test(
        handler: &RuntimeWorkRpcHandler,
        task_id: &str,
        source: &RuntimeTaskLink,
        client_msg_id: &str,
    ) -> (String, ExecutionRequest) {
        let target = parse_handoff_target(&json!({
            "handoffTarget": {
                "runtime": "codex",
                "modelSelection": { "modelName": "gpt-5.4" }
            }
        }))
        .unwrap()
        .expect("ACP -> Codex handoff target");
        let mut payload = json!({
            "taskId": task_id,
            "clientUserMessageId": client_msg_id,
            "message": "Continue in Codex"
        });
        let mut request = ExecutionRequest {
            task_id: task_id.into(),
            prompt: json!("Continue in Codex"),
            ..Default::default()
        };
        let HandoffPreparation::Launch { segment_id, .. } = handler
            .prepare_and_commit_handoff(task_id, source, &target, &mut payload, &mut request, false)
            .await
            .unwrap()
        else {
            panic!("Expected Codex handoff launch for {task_id}");
        };
        (segment_id, request)
    }

    fn seed_acp_task(
        handler: &RuntimeWorkRpcHandler,
        task_id: &str,
        project_path: &str,
        project_key: &str,
        updated_at: i64,
    ) -> RuntimeTaskLink {
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            task_id.into(),
            project_path.to_owned(),
            format!("ACP {task_id}"),
            "acp",
        );
        link.status = "done".into();
        link.runtime_project_key = Some(project_key.to_owned());
        link.updated_at = updated_at;
        link.recency_at = updated_at;
        link.runtime_handle = json!({
            "providerInstanceId": "antigravity",
            "executorSession": { "sessionId": format!("acp-session-{task_id}") },
            "messages": [
                { "id": "u1", "role": "user", "turnId": "t1", "content": "Hello" },
                { "id": "a1", "role": "assistant", "turnId": "t1", "content": "Hi there" }
            ]
        });
        handler.store.try_upsert_task(link).unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn first_turn_codex_handoff_abort_and_recovery_restore_sidebar_state() {
        const CHILD: &str = "WEGENT_TEST_HANDOFF_ABORT_SIDEBAR_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let fixture_home = tempfile::tempdir().unwrap();
            let test_module = module_path!()
                .split_once("::")
                .map(|(_, rest)| rest)
                .unwrap_or(module_path!());
            let test_name = format!(
                "{test_module}::first_turn_codex_handoff_abort_and_recovery_restore_sidebar_state"
            );
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &test_name])
                .env(CHILD, "1")
                .env("CODEX_HOME", fixture_home.path().join("codex"))
                .env("WEGENT_CODEX_HOME", fixture_home.path().join("codex"))
                .env("WEGENT_EXECUTOR_HOME", fixture_home.path().join("executor"))
                .env("WEGENT_WORKBENCH_HOME", fixture_home.path())
                .output()
                .unwrap();
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let project_path = normalize_workspace_path(&workspace.to_string_lossy());
        let db_path = fixture.path().join("tasks.sqlite");
        let (event_tx, _) = tokio::sync::broadcast::channel(32);
        let mut handler = RuntimeWorkRpcHandler::with_event_sender(
            "handoff-abort-sidebar-device",
            "/bin/false",
            event_tx,
        );
        handler.store =
            RuntimeWorkStore::open_device(fixture.path().join("index.json"), &db_path, true);

        let project = handler
            .upsert_local_project(json!({
                "projectKey": "handoff-abort-project",
                "name": "Handoff Abort Project",
                "roots": [project_path]
            }))
            .await
            .unwrap();
        let project_key = project["projectKey"].as_str().unwrap().to_owned();

        let mut codex_peer = RuntimeTaskLink::new_pending(
            "codex-peer-local".into(),
            project_path.clone(),
            "Codex peer".into(),
        );
        codex_peer.thread_id = Some("codex-peer-thread".into());
        codex_peer.runtime_project_key = Some(project_key.clone());
        codex_peer.updated_at = 500;
        codex_peer.recency_at = 500;
        handler.store.try_upsert_task(codex_peer).unwrap();

        let fail_source =
            seed_acp_task(&handler, "acp-fail-task", &project_path, &project_key, 100);
        let cancel_source = seed_acp_task(
            &handler,
            "acp-cancel-task",
            &project_path,
            &project_key,
            110,
        );
        let batch_recover_source = seed_acp_task(
            &handler,
            "acp-batch-recover-task",
            &project_path,
            &project_key,
            120,
        );
        let single_recover_source = seed_acp_task(
            &handler,
            "acp-single-recover-task",
            &project_path,
            &project_key,
            130,
        );

        // Pin & manually order all 4 ACP tasks ahead of the newer Codex peer.
        let ordered_ids = [
            "acp-fail-task",
            "acp-cancel-task",
            "acp-batch-recover-task",
            "acp-single-recover-task",
            "codex-peer-thread",
        ];
        for id in ordered_ids {
            assert_eq!(
                handler
                    .dispatch(
                        "runtime.sidebar.tasks.pin",
                        json!({ "threadId": id, "pinned": true }),
                    )
                    .await
                    .unwrap()["accepted"],
                true
            );
        }
        for id in [
            "acp-fail-task",
            "acp-cancel-task",
            "acp-batch-recover-task",
            "acp-single-recover-task",
        ] {
            assert_eq!(
                handler
                    .dispatch(
                        "runtime.sidebar.tasks.reorder",
                        json!({
                            "projectKey": project_key,
                            "threadId": id,
                            "beforeThreadId": "codex-peer-thread"
                        }),
                    )
                    .await
                    .unwrap()["accepted"],
                true
            );
        }

        let assert_project_order_and_pins = |catalog: &Value| {
            let project_tasks = catalog["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .find(|workspace| workspace["workspaceKind"] == "workspace")
                .unwrap()["tasks"]
                .as_array()
                .unwrap();
            assert_eq!(
                project_tasks
                    .iter()
                    .map(|task| task["taskId"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                vec![
                    "acp-fail-task",
                    "acp-cancel-task",
                    "acp-batch-recover-task",
                    "acp-single-recover-task",
                    "codex-peer-local",
                ]
            );
            for (expected_idx, task) in project_tasks.iter().enumerate() {
                assert_eq!(task["sidebarOrder"], expected_idx);
                assert_eq!(task["pinned"], true);
                assert_eq!(task["pinnedOrder"], expected_idx);
            }
        };

        // 1) First-turn failure via `settle_codex_handoff(None)` + delayed stale forward
        //    migration must restore state to `acp-fail-task` and allow a retry to re-migrate.
        let (fail_seg, fail_req) =
            prepare_codex_handoff_for_test(&handler, "acp-fail-task", &fail_source, "msg-fail")
                .await;
        assert!(handler.register_thread_event_route(
            "attempt-fail-thread",
            "acp-fail-task".into(),
            fail_req.clone(),
            true,
        ));
        wait_for_pinned_key("attempt-fail-thread", Some(0)).await;
        assert!(!handler.settle_codex_handoff("acp-fail-task", &fail_req, None));
        assert!(handler
            .store
            .get_task("acp-fail-task")
            .unwrap()
            .thread_id
            .is_none());
        wait_for_pinned_key("acp-fail-task", Some(0)).await;
        // Simulate a delayed forward migration arriving after failure cleared `thread_id`.
        reconcile_sidebar_task_keys_for_store(
            &handler.store,
            "acp-fail-task",
            &[Some("acp-fail-task"), Some("attempt-fail-thread")],
        );
        let index_after_fail = CodexGlobalProjectIndex::load();
        assert_eq!(
            index_after_fail.pinned_thread_order("acp-fail-task"),
            Some(0)
        );
        assert_eq!(
            index_after_fail.pinned_thread_order("attempt-fail-thread"),
            None
        );

        let after_fail = handler
            .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
            .await
            .unwrap();
        assert_project_order_and_pins(&after_fail);

        // Retry binds a new Codex thread and succeeds: state migrates from local_task_id -> retry thread.
        let retry_token = "00000000-0000-4000-8000-000000000099:retry-1";
        assert!(handler
            .store
            .prepare_handoff_segment_for_retry(
                "acp-fail-task",
                (&fail_seg, fail_req.subtask_id.as_str()),
                retry_token,
                "retry-turn-1",
                Some("msg-fail-retry"),
            )
            .unwrap());
        let mut retry_req = fail_req.clone();
        retry_req
            .extra
            .insert("handoffLaunchToken".into(), json!(retry_token));
        assert!(handler.register_thread_event_route(
            "retry-codex-thread",
            "acp-fail-task".into(),
            retry_req,
            true,
        ));
        wait_for_pinned_key("retry-codex-thread", Some(0)).await;
        assert!(handler
            .store
            .finish_handoff_segment_first_turn(
                "acp-fail-task",
                &fail_seg,
                HandoffExecutionState::Completed,
                Some("retry-codex-thread"),
            )
            .unwrap());

        // 2) First-turn cancellation via `finish_codex_local_task(aborted_handoff_first_turn: true)`.
        let (_cancel_seg, cancel_req) = prepare_codex_handoff_for_test(
            &handler,
            "acp-cancel-task",
            &cancel_source,
            "msg-cancel",
        )
        .await;
        assert!(handler.register_thread_event_route(
            "attempt-cancel-thread",
            "acp-cancel-task".into(),
            cancel_req,
            true,
        ));
        wait_for_pinned_key("attempt-cancel-thread", Some(1)).await;
        let (cancel_tx, _cancel_rx) = oneshot::channel();
        let (_stop_tx, stop_rx) = oneshot::channel();
        let exec_id =
            handler.start_local_task_execution("acp-cancel-task".into(), cancel_tx, stop_rx);
        let aborted_turn = CodexAppServerTurn {
            quota_recovery: None,
            thread_id: "attempt-cancel-thread".into(),
            outcome: ExecutionOutcome::Cancelled {
                message: "cancelled".into(),
            },
            error_type: None,
            response_item_id: None,
            response_value_origin: CodexResponseValueOrigin::Final,
            goal_status: None,
            goal_status_observed: false,
            started_at_ms: None,
            completed_at_ms: None,
            duration_ms: None,
        };
        assert!(handler.finish_codex_local_task(
            "acp-cancel-task",
            exec_id,
            &aborted_turn,
            CodexTaskCompletion {
                status: "cancelled",
                aborted_handoff_first_turn: true,
                recovered: false,
                parent_turn: None,
            },
        ));
        assert!(handler
            .store
            .get_task("acp-cancel-task")
            .unwrap()
            .thread_id
            .is_none());
        wait_for_pinned_key("acp-cancel-task", Some(1)).await;
        let index_after_cancel = CodexGlobalProjectIndex::load();
        assert_eq!(
            index_after_cancel.pinned_thread_order("acp-cancel-task"),
            Some(1)
        );
        assert_eq!(
            index_after_cancel.pinned_thread_order("attempt-cancel-thread"),
            None
        );

        // 3) Startup batch recovery via `reconcile_stale_handoff_segments`.
        let (batch_seg, batch_req) = prepare_codex_handoff_for_test(
            &handler,
            "acp-batch-recover-task",
            &batch_recover_source,
            "msg-batch-recover",
        )
        .await;
        assert!(handler.register_thread_event_route(
            "attempt-batch-crash-thread",
            "acp-batch-recover-task".into(),
            batch_req,
            true,
        ));
        wait_for_pinned_key("attempt-batch-crash-thread", Some(2)).await;

        // 4) On-demand single-task recovery via `reconcile_task_handoff`.
        let (single_seg, single_req) = prepare_codex_handoff_for_test(
            &handler,
            "acp-single-recover-task",
            &single_recover_source,
            "msg-single-recover",
        )
        .await;
        assert!(handler.register_thread_event_route(
            "attempt-single-crash-thread",
            "acp-single-recover-task".into(),
            single_req,
            true,
        ));
        wait_for_pinned_key("attempt-single-crash-thread", Some(3)).await;

        // Simulate a dead foreign process owner on only the batch task first, then single task.
        {
            let db = Connection::open(&db_path).unwrap();
            db.execute(
                "UPDATE runtime_work_handoff_segments SET launch_token=?1
                 WHERE task_id=?2 AND segment_id=?3",
                params![
                    "00000000-0000-4000-8000-000000000001:dead-batch",
                    "acp-batch-recover-task",
                    batch_seg
                ],
            )
            .unwrap();
        }
        assert!(handler.reconcile_stale_handoff_segments());
        assert!(handler
            .store
            .get_task("acp-batch-recover-task")
            .unwrap()
            .thread_id
            .is_none());
        let index_after_batch = CodexGlobalProjectIndex::load();
        assert_eq!(
            index_after_batch.pinned_thread_order("acp-batch-recover-task"),
            Some(2)
        );
        assert_eq!(
            index_after_batch.pinned_thread_order("attempt-batch-crash-thread"),
            None
        );

        {
            let db = Connection::open(&db_path).unwrap();
            db.execute(
                "UPDATE runtime_work_handoff_segments SET launch_token=?1
                 WHERE task_id=?2 AND segment_id=?3",
                params![
                    "00000000-0000-4000-8000-000000000002:dead-single",
                    "acp-single-recover-task",
                    single_seg
                ],
            )
            .unwrap();
        }
        assert!(handler
            .reconcile_task_handoff("acp-single-recover-task")
            .unwrap());
        assert!(handler
            .store
            .get_task("acp-single-recover-task")
            .unwrap()
            .thread_id
            .is_none());
        wait_for_pinned_key("acp-single-recover-task", Some(3)).await;
        let index_after_single = CodexGlobalProjectIndex::load();
        assert_eq!(
            index_after_single.pinned_thread_order("acp-single-recover-task"),
            Some(3)
        );
        assert_eq!(
            index_after_single.pinned_thread_order("attempt-single-crash-thread"),
            None
        );

        // Final projection across all four recovered/retried tasks + peer must preserve order & pins.
        let final_catalog = handler
            .dispatch("runtime.tasks.list", json!({ "preferCached": true }))
            .await
            .unwrap();
        assert_project_order_and_pins(&final_catalog);
        handler.codex_app_server.restart().await;
    }
}
