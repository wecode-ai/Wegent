// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;

use crate::local::app_ipc::AppIpcError;

use super::{
    activate_codex_global_project, bool_field, is_codex_runtime,
    reorder_codex_global_project_thread, reorder_codex_global_projects,
    set_codex_global_project_appearance, set_codex_global_project_pinned,
    set_codex_global_thread_pinned, sidebar_mutation_response, string_field,
    sync_codex_global_remote_projects, workspace_path, CodexGlobalRemoteProject,
    RemoteProjectsSyncOptions, RuntimeTaskLink, RuntimeWorkRpcHandler,
};

pub(in crate::runtime_work::handler) fn sidebar_task_id(link: &RuntimeTaskLink) -> Option<&str> {
    if let Some(thread_id) = link
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        return Some(thread_id);
    }
    if is_codex_runtime(&link.runtime) {
        return None;
    }
    let local_task_id = link.local_task_id.trim();
    (!local_task_id.is_empty()).then_some(local_task_id)
}

pub(super) fn apply_sidebar_task_pin(
    link: &mut RuntimeTaskLink,
    pinned_thread_order: impl FnOnce(&str) -> Option<usize>,
) {
    if let Some(task_id) = sidebar_task_id(link) {
        link.pinned_order = pinned_thread_order(task_id);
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
        let thread_id = self.resolve_sidebar_thread_id(
            string_field(&payload, "threadId")
                .or_else(|| string_field(&payload, "thread_id"))
                .ok_or_else(|| AppIpcError::new("bad_request", "threadId is required"))?,
        );
        let pinned = bool_field(&payload, "pinned")
            .ok_or_else(|| AppIpcError::new("bad_request", "pinned is required"))?;
        let before_thread_id = string_field(&payload, "beforeThreadId")
            .or_else(|| string_field(&payload, "before_thread_id"))
            .map(|thread_id| self.resolve_sidebar_thread_id(thread_id));
        set_codex_global_thread_pinned(&thread_id, pinned, before_thread_id.as_deref())
            .map_err(|error| AppIpcError::new("codex_global_state_error", error))?;
        Ok(sidebar_mutation_response(&self.device_id))
    }

    pub(super) fn resolve_sidebar_thread_id(&self, thread_id: String) -> String {
        self.store
            .get_task(&thread_id)
            .and_then(|task| task.thread_id)
            .filter(|provider_thread_id| !provider_thread_id.trim().is_empty())
            .unwrap_or(thread_id)
    }
}
