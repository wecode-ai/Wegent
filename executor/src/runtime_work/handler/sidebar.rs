// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;

use crate::local::app_ipc::AppIpcError;

use super::{
    activate_codex_global_project, bool_field, log_executor_event,
    migrate_codex_global_thread_keys, reorder_codex_global_project_thread,
    reorder_codex_global_projects, set_codex_global_project_appearance,
    set_codex_global_project_pinned, set_codex_global_thread_pinned_with_cleanup,
    sidebar_mutation_response, string_field, sync_codex_global_remote_projects, workspace_path,
    CodexGlobalRemoteProject, RemoteProjectsSyncOptions, RuntimeTaskLink, RuntimeWorkRpcHandler,
};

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

pub(in crate::runtime_work::handler) fn migrate_sidebar_task_keys_sync(
    from_keys: &[Option<&str>],
    to_key: &str,
) {
    let to_key = to_key.trim();
    if to_key.is_empty() {
        return;
    }
    let candidates: Vec<&str> = from_keys
        .iter()
        .flatten()
        .map(|key| key.trim())
        .filter(|key| !key.is_empty() && *key != to_key)
        .collect();
    if candidates.is_empty() {
        return;
    }
    if let Err(error) = migrate_codex_global_thread_keys(&candidates, to_key) {
        log_executor_event(
            "sidebar task key migration failed",
            &[
                ("from_keys", candidates.join(",")),
                ("to_key", to_key.to_owned()),
                ("error", error),
            ],
        );
    }
}

pub(in crate::runtime_work::handler) fn schedule_sidebar_task_key_migration(
    from_keys: &[Option<&str>],
    to_key: &str,
) {
    let to_key = to_key.trim();
    if to_key.is_empty() {
        return;
    }
    let owned_from: Vec<String> = from_keys
        .iter()
        .flatten()
        .map(|key| key.trim())
        .filter(|key| !key.is_empty() && *key != to_key)
        .map(str::to_owned)
        .collect();
    if owned_from.is_empty() {
        return;
    }
    let owned_to = to_key.to_owned();
    let run = move || {
        let refs: Vec<&str> = owned_from.iter().map(String::as_str).collect();
        if let Err(error) = migrate_codex_global_thread_keys(&refs, &owned_to) {
            log_executor_event(
                "sidebar task key migration failed",
                &[
                    ("from_keys", refs.join(",")),
                    ("to_key", owned_to),
                    ("error", error),
                ],
            );
        }
    };
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
            handle.spawn_blocking(run);
            return;
        }
    }
    run();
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
