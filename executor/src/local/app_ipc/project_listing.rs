// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_runtime::LocalTaskStore;

/// Project catalog reads and SQLite initialization must not occupy the IPC reactor.
pub(super) async fn list(gate: Arc<Mutex<()>>) -> Result<Value, AppIpcError> {
    let permit = gate.lock_owned().await;
    tokio::task::spawn_blocking(move || {
        // Keep the worker bounded even if its caller disconnects or times out.
        let _permit = permit;
        let store = wegent_runtime_logging::project_index_diagnostics::trace(
            "projects_list.init",
            LocalTaskStore::from_env,
        )
        .map_err(task_runtime_error)?;
        serialize_task_value(
            TaskRuntime::list_collaboration_projects(&store).map_err(task_runtime_error)?,
        )
    })
    .await
    .map_err(|error| AppIpcError::new("task_runtime_failed", error.to_string()))?
}

pub(super) async fn import(
    gate: Arc<Mutex<()>>,
    runtime: TaskRuntime,
    params: Value,
) -> Result<Value, AppIpcError> {
    let permit = gate.lock_owned().await;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let project_key = required_task_string(&params, "project_key")?;
        let name = required_task_string(&params, "name")?;
        let roots = params
            .get("roots")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|root| !root.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if roots.is_empty() {
            return Err(AppIpcError::new(
                "bad_request",
                "roots must contain at least one workspace path",
            ));
        }
        serialize_task_value(
            runtime
                .import_code_project(project_key, name, &roots)
                .map_err(task_runtime_error)?,
        )
    })
    .await
    .map_err(|error| AppIpcError::new("task_runtime_failed", error.to_string()))?
}
