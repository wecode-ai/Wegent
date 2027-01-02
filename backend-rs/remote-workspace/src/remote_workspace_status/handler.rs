// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/tasks/{task_id}/remote-workspace/status` matching
//! `app.services.remote_workspace_service.RemoteWorkspaceService.get_status`.
use crate::remote_workspace_payload::ExecutorPayload;
use crate::remote_workspace_tree::workspace_root::{
    ResolveWorkspaceRootError, resolve_executor_workspace_root,
};
use brz_http_server::StatusCode;
use brz_mysql::Mysql;
#[cfg(test)]
use serde_json::json;
use tracing::warn;

use super::app_state::AppState;
use super::http_deps::HttpDependencies;
use super::subtask_history;
use super::task_detail;

const WORKSPACE_ROOT: &str = "/workspace";
const SANDBOX_HOME_ROOT: &str = "/home/user";

#[derive(serde::Serialize)]
pub struct RemoteWorkspaceStatusResponse {
    pub connected: bool,
    pub available: bool,
    pub root_path: String,
    pub reason: Option<&'static str>,
}

/// GET /api/tasks/{task_id}/remote-workspace/status: the remote-workspace
/// status free function, injecting the module's own dependency state.
#[brz_http_server::get(
    "/api/tasks/:task_id/remote-workspace/status",
    group = remote_workspace_status
)]
async fn get_remote_workspace_status(
    #[inject(rws)] state: &crate::StatusState,
    task_id: i64,
    #[auth] current_user: crate::auth::SessionUser,
) -> Result<(StatusCode, RemoteWorkspaceStatusResponse), StatusError> {
    status(state, task_id, i64::from(current_user.id)).await
}

/// A mapped status-endpoint failure.
pub struct StatusError {
    status: StatusCode,
    detail: String,
}

impl From<StatusError> for crate::http_compat::FastApiError {
    fn from(error: StatusError) -> Self {
        crate::http_compat::FastApiError::detail(error.status, error.detail)
    }
}

impl brz_http_server::IntoHttpError for StatusError {
    fn into_http_error(
        self,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        crate::http_compat::FastApiError::from(self).into_http_error(arena)
    }
}

/// Handler body for `GET /api/tasks/{task_id}/remote-workspace/status`.
async fn status(
    state: &std::sync::Arc<AppState<impl Mysql, impl brz_redis::Redis>>,
    task_id: i64,
    user_id: i64,
) -> Result<(StatusCode, RemoteWorkspaceStatusResponse), StatusError> {
    // `remote_workspace_service.get_status`:
    // `_get_task_detail` -> `_get_sandbox_payload` -> `_has_executor_binding`.
    let detail_load = task_detail::load_task_detail(state, task_id, user_id).await;

    let detail = match detail_load {
        Ok(detail) => detail,
        Err(error) => {
            if error.downcast_ref::<task_detail::TaskNotFound>().is_some() {
                return Err(not_found());
            }
            return Err(internal_error(error));
        }
    };

    let binding = connected_executor_binding(&detail.subtasks);
    let response = workspace_status(&state.http, task_id, binding).await?;
    Ok((StatusCode::OK, response))
}

async fn workspace_status(
    http: &HttpDependencies,
    task_id: i64,
    binding: Option<(String, String)>,
) -> Result<RemoteWorkspaceStatusResponse, StatusError> {
    let sandbox = get_sandbox_payload(http, task_id)
        .await
        .map_err(internal_error)?;
    let connected = binding.is_some() || matches!(sandbox, SandboxLookup::Found(_));
    let response = if !connected {
        RemoteWorkspaceStatusResponse {
            connected: false,
            available: false,
            root_path: format!("{WORKSPACE_ROOT}/{task_id}"),
            reason: Some("not_connected"),
        }
    } else if matches!(&sandbox, SandboxLookup::Found(payload) if payload.sandbox_available()) {
        RemoteWorkspaceStatusResponse {
            connected: true,
            available: true,
            root_path: SANDBOX_HOME_ROOT.to_string(),
            reason: None,
        }
    } else {
        let base_url = resolve_base_url(http, task_id, sandbox, binding)
            .await
            .map_err(internal_error)?;
        let (available, root_path, reason) = match base_url.as_deref() {
            None => (
                false,
                format!("{WORKSPACE_ROOT}/{task_id}"),
                Some("sandbox_not_running"),
            ),
            Some(base_url) => {
                match resolve_executor_workspace_root(http.client(), base_url, task_id).await {
                    Ok(root_path) => (true, root_path, None),
                    Err(ResolveWorkspaceRootError::NotFound) => (
                        false,
                        format!("{WORKSPACE_ROOT}/{task_id}"),
                        Some("starting"),
                    ),
                    Err(error) => return Err(workspace_root_status_error(error)),
                }
            }
        };
        RemoteWorkspaceStatusResponse {
            connected: true,
            available,
            root_path,
            reason,
        }
    };

    Ok(response)
}

fn workspace_root_status_error(error: ResolveWorkspaceRootError) -> StatusError {
    let status = match error {
        ResolveWorkspaceRootError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        ResolveWorkspaceRootError::NotFound => StatusCode::NOT_FOUND,
        ResolveWorkspaceRootError::Upstream | ResolveWorkspaceRootError::InvalidResponse => {
            StatusCode::BAD_GATEWAY
        }
    };
    StatusError {
        status,
        detail: error.detail().to_string(),
    }
}

enum SandboxLookup {
    Found(ExecutorPayload),
    Missing,
    Failed,
}

async fn get_sandbox_payload(
    http: &HttpDependencies,
    task_id: i64,
) -> anyhow::Result<SandboxLookup> {
    let endpoint = http.sandbox_status_endpoint(task_id)?;
    let response = match endpoint.get().send().await {
        Ok(response) => response,
        Err(error) => {
            warn!(%task_id, %error, "[remote_workspace] sandbox query failed");
            return Ok(SandboxLookup::Failed);
        }
    };
    if response.status().as_u16() == 404 {
        return Ok(SandboxLookup::Missing);
    }
    if response.status().as_u16() != 200 {
        warn!(
            %task_id,
            status = response.status().as_u16(),
            "[remote_workspace] sandbox query non_200"
        );
        return Ok(SandboxLookup::Failed);
    }
    Ok(response
        .bytes()
        .await
        .ok()
        .and_then(|body| ExecutorPayload::parse(&body))
        .map_or(SandboxLookup::Failed, SandboxLookup::Found))
}

async fn resolve_base_url(
    http: &HttpDependencies,
    task_id: i64,
    sandbox: SandboxLookup,
    binding: Option<(String, String)>,
) -> anyhow::Result<Option<String>> {
    let Some((name, namespace)) = binding else {
        return Ok(None);
    };
    let address = resolve_executor_base_url(http, &name, &namespace);
    // A definitive miss needs no retry. On transport or manager failure,
    // overlap the existing recovery attempt with address resolution while
    // preserving sandbox priority and cancelling an unneeded address lookup.
    if !matches!(sandbox, SandboxLookup::Failed) {
        return address.await;
    }
    recover_base_url(get_sandbox_payload(http, task_id), address).await
}

async fn recover_base_url(
    retry: impl Future<Output = anyhow::Result<SandboxLookup>>,
    address: impl Future<Output = anyhow::Result<Option<String>>>,
) -> anyhow::Result<Option<String>> {
    tokio::pin!(address);
    tokio::pin!(retry);
    let (sandbox, resolved) = tokio::select! {
        result = &mut retry => (result?, None),
        result = &mut address => (retry.await?, Some(result)),
    };
    if let SandboxLookup::Found(payload) = sandbox
        && payload.sandbox_available()
    {
        return Ok(payload
            .base_url
            .map(|url| url.trim_end_matches('/').to_string()));
    }
    match resolved {
        Some(result) => result,
        None => address.await,
    }
}

async fn resolve_executor_base_url(
    http: &HttpDependencies,
    name: &str,
    namespace: &str,
) -> anyhow::Result<Option<String>> {
    let executor_payload = get_executor_payload(http, name, namespace).await?;
    let Some(payload) = executor_payload else {
        return Ok(None);
    };
    let status = payload
        .status
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let base_url = payload.base_url.as_deref();
    let Some(base_url) = base_url.filter(|base_url| !base_url.is_empty()) else {
        return Ok(None);
    };
    if !status.is_empty() && status != "success" {
        return Ok(None);
    }
    Ok(Some(base_url.trim_end_matches('/').to_string()))
}

/// `RemoteWorkspaceService._get_executor_payload`: GET
/// `{executor-manager}/executor/address?executor_name=...&executor_namespace=...`.
/// Transport failures, non-200 responses, and non-object payloads yield
/// `None`, not an error.
async fn get_executor_payload(
    http: &HttpDependencies,
    executor_name: &str,
    executor_namespace: &str,
) -> anyhow::Result<Option<ExecutorPayload>> {
    let endpoint = http.executor_address_endpoint()?;
    let response = endpoint
        .get()
        .query(&[
            ("executor_name", executor_name),
            ("executor_namespace", executor_namespace),
        ])
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            warn!(%error, executor_name, "[remote_workspace] executor address query failed");
            return Ok(None);
        }
    };
    if response.status().as_u16() != 200 {
        warn!(
            status = response.status().as_u16(),
            executor_name, "[remote_workspace] executor address query non_200"
        );
        return Ok(None);
    }
    let body = response.bytes().await.ok();
    if body.as_ref().is_some_and(|body| body.is_empty()) {
        warn!(
            executor_name,
            "[remote_workspace] executor address query empty body"
        );
        return Ok(None);
    }
    Ok(body.as_deref().and_then(ExecutorPayload::parse))
}

/// `RemoteWorkspaceService._has_executor_binding` via
/// `_get_connected_executor_binding`: the newest subtask with a non-deleted
/// executor binding, else the latest deleted binding.
fn connected_executor_binding(
    subtasks: &[subtask_history::SubtaskRow],
) -> Option<(String, String)> {
    let mut latest_deleted: Option<(String, String)> = None;
    for subtask in subtasks.iter().rev() {
        let Some(executor_name) = subtask.executor_name.as_deref() else {
            continue;
        };
        let normalized_name = executor_name.trim();
        if normalized_name.is_empty() {
            continue;
        }
        let normalized_namespace = subtask
            .executor_namespace
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if !subtask.executor_deleted_at {
            return Some((normalized_name.to_string(), normalized_namespace));
        }
        if latest_deleted.is_none() {
            latest_deleted = Some((normalized_name.to_string(), normalized_namespace));
        }
    }
    latest_deleted
}

fn not_found() -> StatusError {
    StatusError {
        status: StatusCode::NOT_FOUND,
        detail: "Task not found".to_string(),
    }
}

fn internal_error(error: anyhow::Error) -> StatusError {
    warn!(%error, "[remote_workspace] internal error");
    StatusError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        detail: "Internal server error".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sandbox_available(value: &Option<serde_json::Value>) -> bool {
        value
            .as_ref()
            .and_then(|value| ExecutorPayload::parse(&serde_json::to_vec(value).unwrap()))
            .is_some_and(|p| p.sandbox_available())
    }

    #[test]
    fn sandbox_availability_requires_running_status_and_base_url() {
        let payload = json!({"status": "running", "base_url": "http://sandbox"});
        assert!(sandbox_available(&Some(payload.clone())));
        let stopped = json!({"status": "stopped", "base_url": "http://sandbox"});
        assert!(!sandbox_available(&Some(stopped)));
        assert!(!sandbox_available(&None));
    }

    #[tokio::test]
    async fn recovered_sandbox_takes_priority_over_executor_address() {
        let recovered = || {
            SandboxLookup::Found(ExecutorPayload {
                status: Some("running".into()),
                base_url: Some("http://sandbox/".into()),
            })
        };
        let (ready, wait) = tokio::sync::oneshot::channel();
        let retry = async {
            wait.await?;
            Ok(recovered())
        };
        let address = async {
            ready.send(()).unwrap();
            Ok(Some("http://executor".to_string()))
        };
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            let url = recover_base_url(retry, address).await.unwrap();
            assert_eq!(url.as_deref(), Some("http://sandbox"));
            recover_base_url(async { Ok(recovered()) }, std::future::pending())
                .await
                .unwrap()
        })
        .await
        .expect("sandbox recovery must not wait for the executor");
        assert_eq!(result.as_deref(), Some("http://sandbox"));
    }

    #[tokio::test]
    async fn missing_sandbox_uses_executor_address_without_repeating_the_lookup() {
        use crate::remote_workspace_tree::workspace_root::test_support::server;
        let (url, requests) = server([(404, "{}"), (200, r#"{"status":"stopped"}"#)]).await;
        let http = HttpDependencies::new(brz_http::Client::builder().build().unwrap(), &url);
        let status = workspace_status(&http, 42, Some(("worker".into(), "default".into())))
            .await
            .ok()
            .expect("workspace status");
        assert!(status.connected);
        assert!(!status.available);
        assert_eq!(status.reason, Some("sandbox_not_running"));
        let requests = requests.await.unwrap();
        assert!(requests[0].starts_with("GET /executor-manager/sandboxes/42 "));
        assert!(requests[1].starts_with("GET /executor-manager/executor/address?"));
    }
}
