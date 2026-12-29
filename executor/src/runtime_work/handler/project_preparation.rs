// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::util::infer_worktree_id;
use sha2::{Digest, Sha256};

pub(super) const DEFERRED_ENVIRONMENT: &str = "deferred_project_environment";

pub(super) fn configure(
    request: &mut ExecutionRequest,
    payload: &Value,
) -> Result<bool, AppIpcError> {
    let Some(mut definition) = payload
        .pointer("/execution/environment")
        .filter(|v| v.is_object())
        .cloned()
    else {
        return Ok(false);
    };
    if payload
        .get("workspaceSourceTask")
        .is_some_and(|v| !v.is_null())
    {
        return Ok(false);
    }
    let id = definition["environmentId"]
        .as_str()
        .ok_or_else(|| AppIpcError::new("invalid_environment", "Project identity is required"))?
        .to_owned();
    let fingerprint = definition["fingerprint"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let config = json!({
                "repositories": definition["repositories"],
                "setupSteps": definition["setupSteps"],
            });
            format!("{:x}", Sha256::digest(config.to_string().as_bytes()))
        });
    definition["environmentId"] = json!(format!(
        "{id}-{}",
        fingerprint.chars().take(12).collect::<String>()
    ));
    definition["fingerprint"] = json!(fingerprint);
    let path = crate::local::environment_prepare::environment_workspace_path(&definition)
        .map_err(|e| AppIpcError::new("invalid_environment", e))?;
    request.project_workspace_path = Some(path);
    request.workspace_source = payload
        .pointer("/execution/workspace/source")
        .and_then(Value::as_str)
        .map(str::to_owned);
    request
        .extra
        .insert(DEFERRED_ENVIRONMENT.into(), definition);
    Ok(true)
}

pub(super) fn needs_preparation(turn: &SpawnTurnRequest) -> bool {
    request_needs_preparation(&turn.request)
}

pub(super) fn request_needs_preparation(request: &ExecutionRequest) -> bool {
    request.extra.contains_key("creation_branch")
        || request.extra.contains_key(DEFERRED_ENVIRONMENT)
        || request.extra.contains_key("deferred_worktree_source_path")
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn commit_prepared_workspace(
        &self,
        turn: &SpawnTurnRequest,
        managed_paths: Option<Vec<String>>,
    ) -> Result<(), AppIpcError> {
        use super::control::connection_events::ci;
        self.persist_prepared_project_workspace(turn)?;
        let repositories = ci::workspace_repositories(&turn.request).await?;
        let id = &turn.local_task_id;
        let workspace = turn.request.cwd().unwrap_or_default();
        let gate = self.task_send_gate(id);
        let _workspace = gate.supervisor_workspace.lock().await;
        let unavailable =
            || AppIpcError::new("task_write_failed", "Could not save prepared workspace");
        let consent = self
            .store
            .read_loaded_task(id, |link| {
                link.supervisor
                    .as_ref()
                    .is_some_and(|s| s.data_egress_acknowledged)
            })
            .ok_or_else(unavailable)?;
        // Resolve outside the store lock and commit the actual checkout and its
        // starting point together before the first model can change either.
        let baseline = if consent && !workspace.trim().is_empty() {
            super::supervisor::workspace_baseline(workspace).await?
        } else {
            None
        };
        self.store
            .update_task_without_snapshot(id, |link| {
                if let Some(keys) = repositories {
                    if link.runtime_handle.get(ci::REPOSITORIES).is_none() {
                        link.runtime_handle[ci::REPOSITORIES] = keys;
                    }
                }
                link.workspace_path = workspace.to_owned();
                if let Some(supervisor) = link
                    .supervisor
                    .as_mut()
                    .filter(|s| s.data_egress_acknowledged)
                {
                    supervisor.baseline_commit_oid = baseline;
                }
                link.runtime_workspace_roots
                    .clone_from(&turn.request.runtime_workspace_roots);
                if let Some(managed) = managed_paths {
                    link.managed_worktree_paths = managed;
                }
                link.updated_at = now_ms();
                store_runtime_execution_request(&mut link.runtime_handle, &turn.request);
            })
            .ok_or_else(unavailable)
    }

    fn persist_prepared_project_workspace(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<(), AppIpcError> {
        if turn
            .request
            .extra
            .get("origin")
            .and_then(|origin| origin.get("projectStore"))
            .and_then(Value::as_str)
            != Some("local")
        {
            return Ok(());
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(|error| {
            AppIpcError::new("project_workspace_persist_failed", error.to_string())
        })?;
        let execution = store
            .execution_by_runtime_task_id(&turn.local_task_id)
            .map_err(|error| {
                AppIpcError::new("project_workspace_persist_failed", error.to_string())
            })?;
        if let Some(execution) = execution {
            let path = turn.request.cwd().unwrap_or_default();
            store
                .update_execution_binding_runtime(
                    execution.id,
                    Some(&json!({
                        "runtime": turn.runtime,
                        "workspacePath": path,
                        "workspaceKind": infer_workspace_kind(path),
                        "worktreeId": infer_worktree_id(path),
                    })),
                    None,
                )
                .map_err(|error| {
                    AppIpcError::new("project_workspace_persist_failed", error.to_string())
                })?;
        }
        Ok(())
    }

    pub(super) async fn prepare_project_environment(
        &self,
        turn: &mut SpawnTurnRequest,
    ) -> Result<(), AppIpcError> {
        let Some(definition) = turn.request.extra.get(DEFERRED_ENVIRONMENT).cloned() else {
            return Ok(());
        };
        log_executor_event(
            "project preparation started",
            &[("local_task_id", turn.local_task_id.clone())],
        );
        let prepare = crate::local::environment_prepare::prepare_environment(&definition);
        tokio::pin!(prepare);
        let prepared = loop {
            let cancelled = self
                .preparing_turns
                .lock()
                .expect("preparation map poisoned")
                .get(&turn.local_task_id)
                .is_some_and(|p| p.cancellation_requested);
            if cancelled {
                return Err(AppIpcError::new(
                    "preparation_cancelled",
                    "Project preparation cancelled",
                ));
            }
            tokio::select! {
                result = &mut prepare => break result.map_err(|error| AppIpcError::new("project_preparation_failed", error))?,
                _ = sleep(Duration::from_millis(100)) => {}
            }
        };
        let path = prepared
            .cwd()
            .ok_or_else(|| {
                AppIpcError::new(
                    "project_preparation_failed",
                    "Project preparation returned no directory",
                )
            })?
            .to_owned();
        turn.request.project_workspace_path = Some(path.clone());
        turn.request.runtime_workspace_roots = prepared.runtime_workspace_roots;
        if turn.request.workspace_source.as_deref() == Some("git_worktree") {
            let worktrees = self.worktrees.clone();
            let worktree_id = turn.local_task_id.clone();
            let plan_source = path.clone();
            let context_roots = turn.request.runtime_workspace_roots.clone();
            let (_, deferred_extra) = tokio::task::spawn_blocking(move || {
                super::multi_worktree::plan_task_worktrees_with_context_blocking(
                    &worktrees,
                    &worktree_id,
                    &plan_source,
                    None,
                    &[],
                    &context_roots,
                    &[],
                    false,
                )
            })
            .await
            .map_err(|error| {
                AppIpcError::new(
                    "worktree_prepare_failed",
                    format!("Worktree planning task failed: {error}"),
                )
            })??;
            for key in super::multi_worktree::DEFERRED_WORKTREE_EXTRA_KEYS {
                turn.request.extra.remove(*key);
            }
            turn.request.extra.extend(deferred_extra);
        }
        turn.request.extra.remove(DEFERRED_ENVIRONMENT);
        log_executor_event(
            "project preparation completed",
            &[("local_task_id", turn.local_task_id.clone())],
        );
        Ok(())
    }
}
