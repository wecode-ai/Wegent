// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;
use std::path::PathBuf;

use crate::{protocol::ExecutionRequest, runtime_work::runtime_task_title};

pub(super) const TASK_SCOPED_ENV_KEYS: &[&str] = &[
    "AUTH_TOKEN",
    "WEGENT_BACKEND_TASK_ID",
    "WEGENT_EXECUTOR_BINARY",
    "WEGENT_EXECUTOR_HOME",
    "WEGENT_PLUGIN_AUTH_BROKER",
    "WEGENT_PLUGIN_AUTH_BROKER_TOKEN",
    "WEGENT_PLUGIN_AUTH_MODE",
    "WEGENT_RUNTIME_AUTH_TOKEN",
    "WEGENT_TURN_BROKER",
    "WEGENT_TURN_BROKER_TOKEN",
    "WEGENT_RUNTIME_BACKEND_URL",
    "WEGENT_SKILL_IDENTITY_TOKEN",
    "WEGENT_SKILL_USER_NAME",
    "WEGENT_TASK_ID",
    "WEGENT_TASK_WORKSPACE",
    "WEWORK_PARENT_TITLE",
];

pub(super) fn is_backend_task(request: &ExecutionRequest) -> bool {
    request.task_id.trim().parse::<i64>().is_ok_and(|id| id > 0)
}

pub(super) fn effective_local_task_id(request: &ExecutionRequest) -> &str {
    request
        .extra
        .get("runtimeLocalTaskId")
        .or_else(|| request.extra.get("runtime_local_task_id"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| request.task_id.trim())
}

pub(super) fn task_identity_env(request: &ExecutionRequest) -> BTreeMap<String, String> {
    shell_identity_env(request, true)
}

pub(super) fn shell_identity_env(
    request: &ExecutionRequest,
    turn_scoped: bool,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    if request.project_group_execution() {
        env.insert("WEGENT_PLUGIN_AUTH_MODE".into(), "project".into());
    } else if turn_scoped {
        env.extend(crate::plugin_account_auth::broker::task_environment(
            effective_local_task_id(request),
        ));
    } else {
        env.extend(crate::plugin_account_auth::broker::environment());
    }
    if is_backend_task(request) {
        env.insert(
            "WEGENT_BACKEND_TASK_ID".to_owned(),
            request.task_id.trim().to_owned(),
        );
    }
    let task_id = effective_local_task_id(request);

    if let Ok(executable) = std::env::current_exe() {
        env.insert(
            "WEGENT_EXECUTOR_BINARY".to_owned(),
            executable.to_string_lossy().into_owned(),
        );
    }

    if !task_id.is_empty() {
        env.insert("WEGENT_TASK_ID".to_owned(), task_id.to_owned());
        let workspace_root = crate::workspace_paths::workspace_root();
        let task_workspace = request
            .cwd()
            .map(PathBuf::from)
            .map(|path| {
                if path.is_absolute() {
                    path
                } else {
                    workspace_root.join(path)
                }
            })
            .unwrap_or_else(|| workspace_root.join(task_id));
        env.insert(
            "WEGENT_TASK_WORKSPACE".to_owned(),
            task_workspace.to_string_lossy().into_owned(),
        );
    }
    if let Some(title) = runtime_task_title(request) {
        env.insert("WEWORK_PARENT_TITLE".to_owned(), title);
    }
    let member_request;
    let request = if request.resolved_agent_kind() == crate::protocol::AgentKind::ClaudeCode
        && crate::task_runtime::mcp::native_project_manager(request).unwrap_or(true)
    {
        member_request = super::manager_tools::shell_request(request);
        &member_request
    } else {
        request
    };
    if let Some(auth_token) = non_empty(request.auth_token.as_deref()) {
        env.insert("AUTH_TOKEN".to_owned(), auth_token.to_owned());
    }
    if let Some(runtime_auth_token) = non_empty(request.runtime_auth_token.as_deref()) {
        if let Some((url, key)) = crate::plugin_account_auth::broker::runtime::launch(
            task_id,
            runtime_auth_token,
            request.backend_url.as_deref(),
            request.auth_token.as_deref(),
            request.extra.get("origin"),
        ) {
            env.insert("WEGENT_TURN_BROKER".into(), url);
            env.insert("WEGENT_TURN_BROKER_TOKEN".into(), key);
        }
        env.insert(
            "WEGENT_RUNTIME_AUTH_TOKEN".to_owned(),
            runtime_auth_token.to_owned(),
        );
    }
    if let Some(backend_url) = super::request_backend_url(request) {
        env.insert("WEGENT_RUNTIME_BACKEND_URL".to_owned(), backend_url);
    }
    if let Some(token) = non_empty(request.skill_identity_token.as_deref()) {
        env.insert("WEGENT_SKILL_IDENTITY_TOKEN".to_owned(), token.to_owned());
    }
    if let Some(user_name) = non_empty(request.user_name.as_deref()) {
        env.insert("WEGENT_SKILL_USER_NAME".to_owned(), user_name.to_owned());
    }

    env
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_local_task_id_stabilizes_thread_identity() {
        let _lock = crate::test_env::lock();
        let previous_workspace_root = std::env::var_os("WORKSPACE_ROOT");
        // SAFETY: the shared test environment lock serializes environment mutation.
        unsafe { std::env::set_var("WORKSPACE_ROOT", "/workspace") };
        let mut request = ExecutionRequest {
            task_id: "123".to_owned(),
            ..ExecutionRequest::default()
        };
        request.extra.insert(
            "runtimeLocalTaskId".to_owned(),
            serde_json::json!("conversation-1"),
        );

        let env = task_identity_env(&request);
        // SAFETY: restore the environment before releasing the shared lock.
        unsafe {
            match previous_workspace_root {
                Some(value) => std::env::set_var("WORKSPACE_ROOT", value),
                None => std::env::remove_var("WORKSPACE_ROOT"),
            }
        }

        assert_eq!(
            env.get("WEGENT_TASK_ID"),
            Some(&"conversation-1".to_owned())
        );
        assert_eq!(env.get("WEGENT_BACKEND_TASK_ID"), Some(&"123".to_owned()));
        assert!(TASK_SCOPED_ENV_KEYS.contains(&"WEGENT_BACKEND_TASK_ID"));
        assert_eq!(
            env.get("WEGENT_TASK_WORKSPACE"),
            Some(
                &std::path::Path::new("/workspace")
                    .join("conversation-1")
                    .display()
                    .to_string()
            )
        );
    }

    #[test]
    fn pulled_collaboration_turn_exposes_runtime_token_separately_from_callback() {
        let request: ExecutionRequest = serde_json::from_value(serde_json::json!({
            "task_id": "runtime-group",
            "task_data": {"project_group_execution": true},
            "auth_token": "callback",
            "runtime_auth_token": "personal-runtime"
        }))
        .unwrap();
        let env = task_identity_env(&request);
        assert_eq!(env["WEGENT_RUNTIME_AUTH_TOKEN"], "personal-runtime");
        assert_eq!(env["WEGENT_PLUGIN_AUTH_MODE"], "project");
    }

    #[test]
    fn runtime_only_task_does_not_claim_a_backend_identity() {
        let request = ExecutionRequest {
            task_id: "runtime-928710216".to_owned(),
            ..ExecutionRequest::default()
        };
        let env = task_identity_env(&request);

        assert_eq!(env.get("WEGENT_TASK_ID"), Some(&request.task_id));
        assert!(!env.contains_key("WEGENT_BACKEND_TASK_ID"));
    }
}
