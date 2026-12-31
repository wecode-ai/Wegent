// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    agents::git_auth::DEVICE_LOCAL, local::command::CommandResult, protocol::ExecutionRequest,
    workspace_paths::task_workspace_dir,
};

struct PreparationGate {
    path: Arc<str>,
    lock: AsyncMutex<()>,
}

type PreparationGates = Mutex<HashMap<Arc<str>, Weak<PreparationGate>>>;

fn preparation_gates() -> &'static PreparationGates {
    static GATES: OnceLock<PreparationGates> = OnceLock::new();
    GATES.get_or_init(Default::default)
}

impl Drop for PreparationGate {
    fn drop(&mut self) {
        let mut gates = preparation_gates()
            .lock()
            .expect("preparation locks poisoned");
        // The last waiter can be cancelled while another caller acquires a
        // replacement gate. Never remove a newer gate for the same path.
        if gates
            .get(&self.path)
            .is_some_and(|gate| std::ptr::eq(gate.as_ptr(), self))
        {
            gates.remove(&self.path);
        }
    }
}

fn preparation_lock(key: &str) -> Arc<PreparationGate> {
    let mut gates = preparation_gates()
        .lock()
        .expect("preparation locks poisoned");
    if let Some(gate) = gates.get(key).and_then(Weak::upgrade) {
        return gate;
    }
    let gate = Arc::new(PreparationGate {
        path: Arc::from(key),
        lock: AsyncMutex::new(()),
    });
    gates.insert(gate.path.clone(), Arc::downgrade(&gate));
    gate
}

pub(crate) fn environment_workspace_path(definition: &Value) -> Result<String, String> {
    let id = definition["environmentId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("Execution environment identity is required")?;
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("Invalid execution environment identity".into());
    }
    if let Some(path) = definition["workspacePath"]
        .as_str()
        .filter(|p| !p.trim().is_empty())
    {
        return Ok(path.to_owned());
    }
    let mut path = task_workspace_dir(&format!("environment-{id}")).join("environment");
    if let Some(primary) = definition["repositories"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|r| r["primary"] == true)
    {
        let relative = primary["path"]
            .as_str()
            .ok_or("Primary repository directory is required")?;
        if relative.is_empty()
            || std::path::Path::new(relative)
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err("Repository directory must be a normalized relative path".into());
        }
        path.push(relative);
    }
    Ok(path.display().to_string())
}

pub(crate) async fn prepare_environment(definition: &Value) -> Result<ExecutionRequest, String> {
    let path = environment_workspace_path(definition)?;
    let gate = preparation_lock(&path);
    let _guard = gate.lock.lock().await;
    let mut request =
        build_prepare_request(definition["environmentId"].as_str().unwrap(), definition);
    if definition["workspacePath"]
        .as_str()
        .is_some_and(|p| !p.trim().is_empty())
    {
        if !std::path::Path::new(&path).is_dir() {
            return Err(format!("Prepared project directory is missing: {path}"));
        }
        request.project_workspace_path = Some(path.clone());
        request.runtime_workspace_roots = vec![path.clone()];
        request.skip_git_clone = true;
        let prepared = crate::agents::git_workspace::prepare_git_workspace(request).await?;
        if prepared.cwd() != Some(path.as_str()) {
            return Err(
                "Prepared project directory does not match its repository configuration".into(),
            );
        }
        return Ok(prepared);
    }
    if definition["repositories"]
        .as_array()
        .is_none_or(Vec::is_empty)
    {
        request = prepare_blank_workspace(request)?;
    }
    let _workspace_lease = crate::agents::git_workspace::acquire_execution_lease(&request)?;
    let prepared = crate::agents::git_workspace::prepare_git_workspace(request)
        .await
        .map_err(|error| format!("Failed to prepare project repositories: {error}"))?;
    crate::agents::environment_setup::prepare_execution_environment(&prepared)
        .await
        .map_err(|error| format!("Failed to run project setup: {error}"))?;
    Ok(prepared)
}

pub async fn execute_environment_prepare(args: &[String], timeout_seconds: f64) -> CommandResult {
    let Some(raw) = args.first() else {
        return CommandResult::error(
            "Execution environment definition is required".to_owned(),
            0.0,
            false,
        );
    };
    let definition: Value = match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(error) => {
            return CommandResult::error(
                format!("Invalid execution environment definition: {error}"),
                0.0,
                false,
            );
        }
    };
    let prepared = match tokio::time::timeout(
        std::time::Duration::from_secs_f64(timeout_seconds.max(0.001)),
        prepare_environment(&definition),
    )
    .await
    {
        Ok(Ok(request)) => request,
        Ok(Err(error)) => return CommandResult::error(error, 0.0, false),
        Err(_) => {
            return CommandResult::error(
                "Execution environment initialization timed out".to_owned(),
                0.0,
                true,
            );
        }
    };
    CommandResult::ok(serde_json::json!({
        "workspacePath": prepared.cwd().unwrap_or_default(),
    }))
}

fn prepare_blank_workspace(mut request: ExecutionRequest) -> Result<ExecutionRequest, String> {
    let environment_root = task_workspace_dir(&request.task_id).join("environment");
    std::fs::create_dir_all(&environment_root).map_err(|error| {
        format!(
            "Failed to create blank execution environment {}: {error}",
            environment_root.display()
        )
    })?;
    let workspace_path = environment_root.display().to_string();
    request.project_workspace_path = Some(workspace_path.clone());
    request.runtime_workspace_roots = vec![workspace_path.clone()];
    request
        .extra
        .insert("environment_root".to_owned(), Value::String(workspace_path));
    Ok(request)
}

fn build_prepare_request(environment_id: &str, definition: &Value) -> ExecutionRequest {
    let repositories = definition
        .get("repositories")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let setup_steps = definition
        .get("setupSteps")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let fingerprint = definition
        .get("fingerprint")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let mut request = ExecutionRequest {
        task_id: format!("environment-{environment_id}"),
        subtask_id: "prepare".to_owned(),
        ..ExecutionRequest::default()
    };
    // Preparation carries no task-scoped token, and repositories may span several
    // domains, so every clone resolves the credentials configured on the device.
    request.extra.insert(
        "git_auth_transport".to_owned(),
        Value::String(DEVICE_LOCAL.to_owned()),
    );
    request.extra.insert(
        "execution".to_owned(),
        serde_json::json!({
            "workspace": {
                "repositories": repositories,
            },
            "setup": {
                "steps": setup_steps,
                "fingerprint": fingerprint,
            },
        }),
    );
    request
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preparation_gate_survives_other_waiters_and_releases_only_its_path() {
        let path = "test-preparation-waiters";
        let first = preparation_lock(path);
        let other = preparation_lock("test-unrelated-workspace");
        let guard = first.lock.try_lock().unwrap();
        let waiter = preparation_lock(path);
        assert!(waiter.lock.try_lock().is_err());
        assert!(other.lock.try_lock().is_ok());
        drop(guard);
        drop(first);
        assert!(Arc::ptr_eq(&waiter, &preparation_lock(path)));
        drop(waiter);
        assert!(!preparation_gates().lock().unwrap().contains_key(path));
    }

    #[test]
    fn prepare_request_resolves_credentials_on_the_device() {
        let request = build_prepare_request(
            "project-1",
            &serde_json::json!({
                "repositories": [{
                    "url": "https://git.example.com/team/repository.git",
                    "path": "repository",
                    "primary": true
                }]
            }),
        );

        assert!(crate::agents::git_auth::uses_device_local_git_credentials(
            &request
        ));
    }

    #[tokio::test]
    async fn rejects_invalid_environment_definition_before_running_commands() {
        let result = execute_environment_prepare(&["not-json".to_owned()], 1.0).await;

        assert!(!result.success);
        assert_eq!(result.exit_code, None);
        assert!(result
            .error
            .as_deref()
            .is_some_and(|error| error.starts_with("Invalid execution environment definition:")));
    }
}
