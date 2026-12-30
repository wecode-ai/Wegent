// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Executor-manager HTTP dependency for the task delete path.
//!
//! Mirrors the httpx calls `app.services.execution._ExecutorRuntimeClient`
//! issues during `delete_task`:
//!
//! * `get_sandbox` — `GET {base}/executor-manager/sandboxes/{id}` with a 30s
//!   timeout, mapping 404 to "not found" and any other failure to "failed";
//! * `delete_sandbox` — `DELETE {base}/executor-manager/sandboxes/{id}` with a
//!   180s timeout;
//! * `cleanup_sandbox_by_task_id` — `POST
//!   {base}/executor-manager/sandboxes/cleanup-by-task` with a 180s timeout;
//! * `executor_kinds_service.delete_executor_task_sync` — `POST
//!   {base}/executor-manager/executor/delete` with a 30s timeout.
//!
//! The client is built once at startup from `EXECUTOR_MANAGER_URL` (source
//! default `http://localhost:8001`) and retained for the process lifetime.

use std::time::Duration;
pub mod validation;

use anyhow::{Context as _, Result};
use brz_http::{Client, Endpoint, reqwest};
use serde::Serialize;

use brz_json::OpaqueJson;

/// `settings.EXECUTOR_MANAGER_URL`'s source default (`app/core/config.py`).
pub const DEFAULT_EXECUTOR_MANAGER_URL: &str = "http://localhost:8001";

/// `settings.EXECUTOR_CANCEL_TASK_URL`'s source default
/// (`app/core/config.py`).
pub const DEFAULT_EXECUTOR_CANCEL_TASK_URL: &str =
    "http://localhost:8001/executor-manager/tasks/cancel";

/// `_call_executor_cancel`'s httpx timeout.
const CANCEL_TASK_TIMEOUT: Duration = Duration::from_secs(60);

/// `_ExecutorRuntimeClient.get_sandbox`'s httpx timeout.
const GET_SANDBOX_TIMEOUT: Duration = Duration::from_secs(30);
/// `delete_sandbox` / `cleanup_sandbox_by_task_id`'s httpx timeout.
const SANDBOX_MUTATION_TIMEOUT: Duration = Duration::from_secs(180);
/// `delete_executor_task_sync`'s requests timeout.
const DELETE_EXECUTOR_TIMEOUT: Duration = Duration::from_secs(30);
/// `ArchiveService._call_executor_archive`'s wait before archive recovery.
const EXECUTOR_ARCHIVE_TIMEOUT: Duration = Duration::from_secs(120);
/// `ArchiveService._call_executor_restore`'s httpx timeout.
const EXECUTOR_RESTORE_TIMEOUT: Duration = Duration::from_secs(120);
const EXECUTOR_PREPARE_TIMEOUT: Duration = Duration::from_secs(180);
/// `RemoteWorkspaceService`'s `request_timeout` default (5.0s,
/// `remote_workspace_service.py:44`) used by the executor address probe.
const EXECUTOR_ADDRESS_TIMEOUT: Duration = Duration::from_secs(5);

/// The `user-agent` an `httpx.AsyncClient` sends. The source archive call
/// (`ArchiveService._call_executor_archive`) opens one
/// `httpx.AsyncClient(timeout=120.0)`, so its request carries this value.
const SOURCE_USER_AGENT: &str = "python-httpx/0.28.1";

/// Executor-manager calls use a client with connect and read limits and
/// carry individual request deadlines.
const EXECUTOR_CLIENT_TIMEOUT: Duration = Duration::from_secs(120);

/// `_ExecutorRuntimeClient.get_sandbox`'s result: the source's
/// `(payload, error)` pair collapsed to the branches `delete_task` reads.
#[derive(Debug)]
pub enum SandboxLookup {
    /// HTTP 200 with a decodable body.
    Found,
    /// HTTP 404 (`(None, None)`).
    NotFound,
    /// Any other failure (`(None, Some(error))`).
    Failed,
}

/// `ArchiveService._call_executor_archive`'s result when the runtime answered:
/// the decoded archive metadata, or the source's `ArchiveOutcome.EMPTY_SANDBOX`
/// sentinel for an initialized sandbox with no data (`204 No Content` on a
/// `runtime_type="sandbox"` request).
#[derive(Debug)]
pub enum ArchiveOutcome {
    /// A successful response with a decoded JSON body.
    Archived(serde_json::Value),
    /// `204 No Content` for a sandbox runtime (`EMPTY_SANDBOX`).
    EmptySandbox,
}

/// The executor binding returned after preparing a runtime.
#[derive(Debug, serde::Deserialize)]
pub struct PreparedExecutor {
    pub executor_name: String,
    pub executor_namespace: Option<String>,
}

/// `cleanup_sandbox_by_task_id`'s request body.
#[derive(Serialize)]
struct CleanupByTaskRequest {
    task_id: i64,
    dry_run: bool,
    archive_before_delete: bool,
}

/// `_call_executor_cancel`'s request body.
#[derive(Serialize)]
struct ExecutorCancelRequest {
    task_id: i64,
}

/// `executor_kinds_service.delete_executor_task_sync`'s request body.
#[derive(Serialize)]
struct ExecutorDeleteRequest<'a> {
    executor_name: &'a str,
    executor_namespace: &'a str,
}

/// `ArchiveService._call_executor_restore`'s request body.
#[derive(Serialize)]
struct ExecutorRestoreRequest<'a> {
    task_id: i64,
    download_url: &'a str,
    executor_name: &'a str,
    executor_namespace: &'a str,
    runtime_type: &'a str,
}

/// The retained executor-manager client and its resolved base URL.
///
/// Cloning shares the retained HTTP client; request-scoped code takes a clone
/// of the startup-owned instance instead of building a new pool.
#[derive(Clone)]
pub struct ExecutorManager {
    client: Client,
    archive_client: Client,
    recovery_client: Client,
    base: String,
    /// `settings.EXECUTOR_CANCEL_TASK_URL`, which the source keeps as an
    /// independent absolute URL rather than deriving it from the manager base.
    cancel_url: String,
}

impl ExecutorManager {
    /// Ask a runtime to upload its workspace to an application-signed object URL.
    ///
    /// `runtime_type` selects the executor kind the runtime archives: the
    /// deletion flow archives an `executor` while the sandbox endpoints archive
    /// `sandbox` (`ArchiveService._call_executor_archive`).
    ///
    /// A `204 No Content` sandbox response carries no body and selects
    /// `ArchiveOutcome::EmptySandbox`. Every other non-2xx status is the
    /// source's `HTTPStatusError`, and a 2xx with an empty or undecodable body
    /// is its `JSONDecodeError`; both surface as `Err`, which the archive
    /// services treat as a failed call.
    pub async fn archive_workspace(
        &self,
        task_id: i64,
        upload_url: &str,
        executor_name: &str,
        executor_namespace: &str,
        max_size_mb: u64,
        runtime_type: &str,
    ) -> Result<ArchiveOutcome> {
        let request = self.archive_client.post(self.archive_url())?;
        Self::send_archive(
            request,
            task_id,
            upload_url,
            executor_name,
            executor_namespace,
            max_size_mb,
            runtime_type,
        )
        .await
    }

    /// The dedicated archive pool, configured once when the executor client starts.
    pub fn archive_http_client(&self) -> &Client {
        &self.archive_client
    }

    /// Archive using the request-bound handle to the dedicated pool.
    #[allow(clippy::too_many_arguments)]
    pub async fn archive_workspace_with_http(
        &self,
        http: &brz_http::RequestHttp<'_>,
        task_id: i64,
        upload_url: &str,
        executor_name: &str,
        executor_namespace: &str,
        max_size_mb: u64,
        runtime_type: &str,
    ) -> Result<ArchiveOutcome> {
        let request = http.post(self.archive_url())?;
        Self::send_archive(
            request,
            task_id,
            upload_url,
            executor_name,
            executor_namespace,
            max_size_mb,
            runtime_type,
        )
        .await
    }

    fn archive_url(&self) -> String {
        format!("{}/executor-manager/executor/archive", self.base)
    }

    async fn send_archive(
        request: brz_http::RequestBuilder,
        task_id: i64,
        upload_url: &str,
        executor_name: &str,
        executor_namespace: &str,
        max_size_mb: u64,
        runtime_type: &str,
    ) -> Result<ArchiveOutcome> {
        let request = request
            .json(&serde_json::json!({
                "task_id": task_id, "upload_url": upload_url,
                "executor_name": executor_name, "executor_namespace": executor_namespace,
                "max_size_mb": max_size_mb, "runtime_type": runtime_type,
            }))
            .header("user-agent", SOURCE_USER_AGENT);
        tokio::time::timeout(EXECUTOR_ARCHIVE_TIMEOUT, async {
            let response = request.send().await?;
            if response.status().as_u16() == 204 && runtime_type == "sandbox" {
                return Ok(ArchiveOutcome::EmptySandbox);
            }
            if !response.status().is_success() {
                anyhow::bail!("executor archive returned HTTP {}", response.status());
            }
            Ok(ArchiveOutcome::Archived(response.json().await?))
        })
        .await?
    }

    /// Build the client from `EXECUTOR_MANAGER_URL` and
    /// `EXECUTOR_CANCEL_TASK_URL`, falling back to the source defaults when
    /// either is unset.
    pub fn from_env() -> Result<Self> {
        let base = std::env::var("EXECUTOR_MANAGER_URL")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_EXECUTOR_MANAGER_URL.to_owned());
        let cancel_url = std::env::var("EXECUTOR_CANCEL_TASK_URL")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_EXECUTOR_CANCEL_TASK_URL.to_owned());
        Self::with_cancel_url(base, cancel_url)
    }

    pub fn new(base: impl Into<String>) -> Result<Self> {
        let base = base.into();
        let cancel_url = format!(
            "{}/executor-manager/tasks/cancel",
            base.trim_end_matches('/')
        );
        Self::with_cancel_url(base, cancel_url)
    }

    /// Use an owned transport with caller-selected runtime HTTP timeout policy.
    pub fn with_http_client(mut self, client: Client) -> Self {
        self.archive_client = client.clone();
        self.client = client;
        self
    }

    fn with_cancel_url(base: impl Into<String>, cancel_url: String) -> Result<Self> {
        let client = Client::builder()
            .connect_timeout(EXECUTOR_CLIENT_TIMEOUT)
            .read_timeout(EXECUTOR_CLIENT_TIMEOUT)
            .build()
            .context("failed to build the executor-manager HTTP client")?;
        // The archive deadline covers the entire exchange on the application clock.
        // Start without Breeze's independent transport-level connect/read timers.
        let archive_client = reqwest::Client::builder()
            .build()
            .map(Client::from)
            .context("failed to build the executor archive HTTP client")?;
        // A Pod may take seconds to prepare or restore before sending headers.
        // The requests on this client still carry their individual deadlines.
        let recovery_client = Client::builder()
            .connect_timeout(EXECUTOR_CLIENT_TIMEOUT)
            .read_timeout(EXECUTOR_PREPARE_TIMEOUT)
            .build()
            .context("failed to build the executor recovery HTTP client")?;
        Ok(Self {
            client,
            archive_client,
            recovery_client,
            base: base.into().trim_end_matches('/').to_owned(),
            cancel_url,
        })
    }

    /// `GET {base}/executor-manager/sandboxes/{task_id}`.
    fn sandbox_endpoint(&self, task_id: &str) -> Result<Endpoint> {
        self.client
            .endpoint_named(
                format!("{}/executor-manager/sandboxes/{task_id}", self.base),
                sandbox_metric_name(&self.base),
            )
            .map_err(anyhow::Error::from)
    }

    /// `_ExecutorRuntimeClient.get_sandbox`.
    pub async fn get_sandbox(&self, task_id: &str) -> SandboxLookup {
        let Ok(endpoint) = self.sandbox_endpoint(task_id) else {
            return SandboxLookup::Failed;
        };
        let response = match endpoint.get().timeout(GET_SANDBOX_TIMEOUT).send().await {
            Ok(response) => response,
            Err(_) => return SandboxLookup::Failed,
        };
        let status = response.status().as_u16();
        if status == 404 {
            return SandboxLookup::NotFound;
        }
        if !(200..300).contains(&status) {
            return SandboxLookup::Failed;
        }
        // `response.json()` accepts any JSON document; a body that does not
        // decode is the source's exception branch.
        match response.json::<OpaqueJson>().await {
            Ok(_) => SandboxLookup::Found,
            Err(_) => SandboxLookup::Failed,
        }
    }

    /// `RemoteWorkspaceService._get_executor_payload`
    /// (`remote_workspace_service.py:522-581`): GET
    /// `{base}/executor-manager/executor/address?executor_name=...&executor_namespace=...`.
    /// A transport failure, a non-200 response, an empty body, or a non-object
    /// payload yields `None`; the callers treat that as "still alive".
    pub async fn executor_address(
        &self,
        executor_name: &str,
        executor_namespace: &str,
    ) -> Option<serde_json::Value> {
        let endpoint = self
            .recovery_client
            .endpoint_named(
                format!("{}/executor-manager/executor/address", self.base),
                format!("{}/executor-manager/executor/address", self.base),
            )
            .ok()?;
        let response = endpoint
            .get()
            .query(&[
                ("executor_name", executor_name),
                ("executor_namespace", executor_namespace),
            ])
            .timeout(EXECUTOR_ADDRESS_TIMEOUT)
            .send()
            .await
            .ok()?;
        if response.status().as_u16() != 200 {
            return None;
        }
        let body = response.bytes().await.ok()?;
        if body.is_empty() {
            return None;
        }
        serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .filter(serde_json::Value::is_object)
    }

    /// `_ExecutorRuntimeClient.delete_sandbox`: `(deleted, error)`.
    pub async fn delete_sandbox(&self, task_id: &str) -> (bool, Option<String>) {
        let Ok(endpoint) = self.sandbox_endpoint(task_id) else {
            return (false, Some("sandbox endpoint unavailable".to_owned()));
        };
        let response = match endpoint
            .delete()
            .timeout(SANDBOX_MUTATION_TIMEOUT)
            .send()
            .await
        {
            Ok(response) => response,
            Err(error) => return (false, Some(error.to_string())),
        };
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            (true, None)
        } else {
            (false, Some(format!("HTTP {status}")))
        }
    }

    /// Read the stored runtime without probing its health or taking another
    /// lifecycle lease. Only explicit absence permits clearing empty bindings.
    pub async fn sandbox_cleanup_state(&self, task_id: i64) -> SandboxLookup {
        #[derive(serde::Deserialize)]
        struct CleanupState {
            present: bool,
        }
        let Ok(endpoint) = self.client.endpoint_named(
            format!(
                "{}/executor-manager/sandboxes/{task_id}/cleanup-state",
                self.base
            ),
            format!("{}/cleanup-state", sandbox_metric_name(&self.base)),
        ) else {
            return SandboxLookup::Failed;
        };
        let Ok(response) = endpoint.get().timeout(GET_SANDBOX_TIMEOUT).send().await else {
            return SandboxLookup::Failed;
        };
        if response.status().as_u16() != 200 {
            return SandboxLookup::Failed;
        }
        match response.json::<CleanupState>().await {
            Ok(CleanupState { present: true }) => SandboxLookup::Found,
            Ok(CleanupState { present: false }) => SandboxLookup::NotFound,
            Err(_) => SandboxLookup::Failed,
        }
    }

    /// The receiver atomically replaces the caller's task lifecycle owner.
    /// A missing route or ambiguous response must leave bindings retryable.
    pub async fn terminate_sandbox_with_lease(
        &self,
        task_id: i64,
        owner_token: &str,
    ) -> Result<()> {
        #[derive(serde::Deserialize)]
        struct Termination {
            sandbox_id: String,
            status: String,
        }
        let endpoint = self
            .client
            .endpoint_named(
                format!(
                    "{}/executor-manager/sandboxes/{task_id}/terminate-with-lease",
                    self.base
                ),
                format!("{}/terminate-with-lease", sandbox_metric_name(&self.base)),
            )
            .map_err(|_| anyhow::anyhow!("invalid endpoint"))?;
        let response = endpoint
            .post()
            .json(&serde_json::json!({"owner_token": owner_token}))
            .timeout(SANDBOX_MUTATION_TIMEOUT)
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("transport failure"))?;
        anyhow::ensure!(
            response.status().is_success(),
            "HTTP {}",
            response.status().as_u16()
        );
        anyhow::ensure!(
            response.json::<Termination>().await.is_ok_and(|result| {
                result.sandbox_id == task_id.to_string() && result.status == "terminated"
            }),
            "invalid termination acknowledgement"
        );
        Ok(())
    }

    /// A project deletion requires positive confirmation of runtime cleanup.
    pub async fn cleanup_sandbox_by_task(&self, task_id: i64) -> Result<bool> {
        #[derive(serde::Deserialize)]
        struct Cleanup {
            deleted: Option<bool>,
            redis_cleared: Option<bool>,
            reason: Option<String>,
        }
        let endpoint = self.client.endpoint_named(
            format!("{}/executor-manager/sandboxes/cleanup-by-task", self.base),
            format!("{}/executor-manager/sandboxes/cleanup-by-task", self.base),
        )?;
        let body = CleanupByTaskRequest {
            task_id,
            dry_run: false,
            archive_before_delete: false,
        };
        let response = endpoint
            .post()
            .json(&body)
            .timeout(SANDBOX_MUTATION_TIMEOUT)
            .send()
            .await?;
        anyhow::ensure!(
            response.status().is_success(),
            "runtime cleanup unavailable"
        );
        let cleanup: Cleanup = response.json().await?;
        anyhow::ensure!(
            !matches!(
                cleanup.reason.as_deref(),
                Some(
                    "executor_manager_error"
                        | "sandbox_lookup_failed"
                        | "sandbox_storage_unavailable"
                )
            ),
            "runtime cleanup unavailable"
        );
        Ok(match cleanup.reason.as_deref() {
            Some("already_terminated") => cleanup.deleted == Some(true),
            Some("sandbox_deleted" | "sandbox_metadata_cleared") => {
                cleanup.redis_cleared == Some(true)
            }
            _ => false,
        })
    }

    /// `_call_executor_cancel`: `POST {EXECUTOR_CANCEL_TASK_URL}` with
    /// `{"task_id": task_id}`. The source logs an HTTP error (status plus the
    /// first 1000 characters of the body) or a transport error and never
    /// propagates it, so a failure cannot change the cancel response.
    pub async fn cancel_task(&self, task_id: i64) {
        let endpoint = match self
            .client
            .endpoint_named(self.cancel_url.clone(), self.cancel_url.clone())
        {
            Ok(endpoint) => endpoint,
            Err(error) => {
                tracing::error!(%task_id, %error, "executor cancel endpoint unavailable");
                return;
            }
        };
        let response = match endpoint
            .post()
            .json(&ExecutorCancelRequest { task_id })
            .timeout(CANCEL_TASK_TIMEOUT)
            .send()
            .await
        {
            Ok(response) => response,
            Err(error) => {
                tracing::error!(
                    %task_id,
                    %error,
                    "error calling executor_manager to cancel task"
                );
                return;
            }
        };
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            return;
        }
        let body = response.text().await.unwrap_or_default();
        let preview: String = body.chars().take(1000).collect();
        tracing::error!(
            %task_id,
            status,
            body = %preview,
            "executor_manager rejected the task cancel"
        );
    }

    /// Deliver the cancellation to the running subtask's executor. The
    /// executor callback owns the terminal state transition.
    pub async fn cancel_subtask(
        &self,
        task_id: i64,
        subtask_id: i64,
        executor_name: Option<&str>,
    ) -> Result<bool> {
        let mut payload = serde_json::json!({"task_id": task_id, "subtask_id": subtask_id});
        if let Some(name) = executor_name.filter(|name| !name.is_empty()) {
            payload["executor_name"] = serde_json::json!(name);
        }
        let response = self
            .client
            .post(format!("{}/executor-manager/v1/cancel", self.base))?
            .json(&payload)
            .timeout(CANCEL_TASK_TIMEOUT)
            .send()
            .await?;
        Ok(response.status().as_u16() == 200)
    }

    /// `executor_kinds_service.delete_executor_task_sync`: a synchronous POST
    /// to `EXECUTOR_DELETE_TASK_URL`. A failure is reported to the caller,
    /// which logs and continues.
    pub async fn delete_executor_task(
        &self,
        executor_name: &str,
        executor_namespace: &str,
    ) -> Result<()> {
        self.delete_named_executor(executor_name, executor_namespace, false)
            .await
    }

    /// Project deletion may retry after a previous attempt removed the executor.
    pub async fn delete_project_executor(
        &self,
        executor_name: &str,
        executor_namespace: &str,
    ) -> Result<()> {
        self.delete_named_executor(executor_name, executor_namespace, true)
            .await
    }

    async fn delete_named_executor(
        &self,
        executor_name: &str,
        executor_namespace: &str,
        allow_missing: bool,
    ) -> Result<()> {
        let endpoint = self
            .client
            .endpoint_named(
                format!("{}/executor-manager/executor/delete", self.base),
                format!("{}/executor-manager/executor/delete", self.base),
            )
            .map_err(anyhow::Error::from)?;
        let body = ExecutorDeleteRequest {
            executor_name,
            executor_namespace,
        };
        let response = endpoint
            .post()
            .json(&body)
            .timeout(DELETE_EXECUTOR_TIMEOUT)
            .send()
            .await
            .context("failed to call the executor delete endpoint")?;
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            let body = response.json::<serde_json::Value>().await?;
            // Only expose known outcomes. Manager messages can include runtime details.
            let outcome = match body.get("status").and_then(|value| value.as_str()) {
                Some("success") => return Ok(()),
                Some("not_found") if allow_missing => return Ok(()),
                Some(value @ ("not_found" | "failed" | "unauthorized")) => value,
                Some(_) => "unknown",
                None if body == true => return Ok(()),
                None if body == false => "false",
                None => "invalid_response",
            };
            anyhow::bail!("executor deletion failed (HTTP {status}, status={outcome})")
        } else {
            let detail = response.text().await.unwrap_or_default();
            anyhow::bail!("executor delete returned HTTP {status}: {detail}")
        }
    }

    /// Prepare an executor with the normal execution request without dispatching it.
    pub async fn prepare_executor(&self, request: &impl Serialize) -> Result<PreparedExecutor> {
        let url = format!("{}/executor-manager/executors/prepare", self.base);
        let response = self
            .recovery_client
            .post(url)?
            .json(request)
            .timeout(EXECUTOR_PREPARE_TIMEOUT)
            .send()
            .await
            .context("Could not prepare the executor")?;
        if !response.status().is_success() {
            let status = response.status();
            let payload = response.json::<serde_json::Value>().await.ok();
            if let Some(detail) = payload.as_ref().and_then(|value| value["detail"].as_str()) {
                anyhow::bail!("{detail}");
            }
            anyhow::bail!("Executor preparation returned HTTP {status}");
        }
        let executor = response
            .json::<PreparedExecutor>()
            .await
            .context("Executor preparation returned an invalid binding")?;
        anyhow::ensure!(
            !executor.executor_name.trim().is_empty(),
            "Executor preparation returned an empty executor name"
        );
        Ok(executor)
    }

    /// `ArchiveService._call_executor_restore`: `POST
    /// {base}/executor-manager/executor/restore` with a 120s timeout. The
    /// source returns the decoded JSON body, or `None` on any transport error,
    /// non-2xx status, or undecodable body.
    pub async fn restore_workspace(
        &self,
        task_id: i64,
        download_url: &str,
        executor_name: &str,
        executor_namespace: &str,
        runtime_type: &str,
    ) -> Option<serde_json::Value> {
        let endpoint = self
            .recovery_client
            .endpoint_named(
                format!("{}/executor-manager/executor/restore", self.base),
                format!("{}/executor-manager/executor/restore", self.base),
            )
            .ok()?;
        let body = ExecutorRestoreRequest {
            task_id,
            download_url,
            executor_name,
            executor_namespace,
            runtime_type,
        };
        let response = endpoint
            .post()
            .json(&body)
            .timeout(EXECUTOR_RESTORE_TIMEOUT)
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        response.json::<serde_json::Value>().await.ok()
    }
}

/// Groups sandbox requests by configured service address rather than task ID.
pub fn sandbox_metric_name(base: &str) -> String {
    format!(
        "{}/executor-manager/sandboxes/:task_id",
        base.trim_end_matches('/')
    )
}

#[cfg(test)]
mod metric_name_tests {
    #[test]
    fn sandbox_metric_preserves_service_address_and_templates_id() {
        assert_eq!(
            super::sandbox_metric_name("https://manager.example:8443/prefix/"),
            "https://manager.example:8443/prefix/executor-manager/sandboxes/:task_id"
        );
    }
}

#[cfg(test)]
mod archive_request_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// Read one HTTP/1.1 request, capturing its head and body bytes.
    pub(super) fn read_request(stream: &mut std::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            let n = stream.read(&mut chunk).unwrap();
            assert_ne!(n, 0, "client closed before sending a request head");
            buf.extend_from_slice(&chunk[..n]);
            if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break at + 4;
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).to_ascii_lowercase();
        let content_length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .map_or(0, |value| value.trim().parse::<usize>().unwrap());
        while buf.len() < header_end + content_length {
            let n = stream.read(&mut chunk).unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[tokio::test]
    async fn leased_cleanup_requires_positive_confirmation_for_the_requested_sandbox() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let manager =
            ExecutorManager::new(format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for (status, body) in [
                ("404 Not Found", r#"{"present":false}"#),
                ("200 OK", r#"{"present":false}"#),
                (
                    "404 Not Found",
                    r#"{"sandbox_id":"42","status":"terminated"}"#,
                ),
                ("200 OK", r#"{"sandbox_id":"43","status":"terminated"}"#),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                read_request(&mut stream);
                write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        assert!(matches!(
            manager.sandbox_cleanup_state(42).await,
            SandboxLookup::Failed
        ));
        assert!(matches!(
            manager.sandbox_cleanup_state(42).await,
            SandboxLookup::NotFound
        ));
        for reason in ["HTTP 404", "invalid termination acknowledgement"] {
            let error = manager
                .terminate_sandbox_with_lease(42, "fixture")
                .await
                .unwrap_err();
            assert_eq!(error.to_string(), reason);
        }
        server.join().unwrap();
    }

    /// The source `ArchiveService._call_executor_archive` opens an
    /// `httpx.AsyncClient`, so its request carries
    /// `user-agent: python-httpx/0.28.1`. The dependency matcher requires the
    /// same header on the Target's archive call.
    #[tokio::test]
    async fn archive_request_carries_the_source_httpx_user_agent() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_request(&mut stream);
            tx.send(request).unwrap();
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                      Content-Length: 16\r\nConnection: close\r\n\r\n{\"size_bytes\":1}",
                )
                .unwrap();
            stream.flush().unwrap();
        });

        let manager = ExecutorManager::new(format!("http://{addr}")).unwrap();
        let ArchiveOutcome::Archived(result) = manager
            .archive_workspace(
                1,
                "http://upload.invalid/object",
                "exec",
                "",
                2048,
                "sandbox",
            )
            .await
            .unwrap()
        else {
            panic!("a 200 body is an archive result");
        };
        assert_eq!(result["size_bytes"], serde_json::json!(1));

        let request = rx.recv().unwrap().to_ascii_lowercase();
        assert!(
            request.starts_with("post /executor-manager/executor/archive http/1.1"),
            "{request}"
        );
        assert!(
            request.contains("user-agent: python-httpx/0.28.1"),
            "{request}"
        );
    }

    /// The source archive call's `httpx` read budget is 120s. `brz_http`'s
    /// client would otherwise keep its 400ms per-read default and abort the
    /// request while Replay is still delivering the recorded response, which
    /// surfaced as `failed to write native response` on the engine side. A
    /// response delayed past 400ms must still be consumed.
    #[tokio::test]
    async fn archive_request_survives_a_delayed_recorded_response() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_request(&mut stream);
            std::thread::sleep(Duration::from_millis(600));
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                      Content-Length: 16\r\nConnection: close\r\n\r\n{\"size_bytes\":2}",
                )
                .unwrap();
            stream.flush().unwrap();
        });

        let manager = ExecutorManager::new(format!("http://{addr}")).unwrap();
        let ArchiveOutcome::Archived(result) = manager
            .archive_workspace(
                1,
                "http://upload.invalid/object",
                "exec",
                "",
                2048,
                "sandbox",
            )
            .await
            .unwrap()
        else {
            panic!("a 200 body is an archive result");
        };
        assert_eq!(result["size_bytes"], serde_json::json!(2));
    }

    #[tokio::test]
    async fn archive_deadline_cancels_a_stalled_response_body() {
        use tokio::sync::oneshot;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (response_sent, response_started) = oneshot::channel();
        let (connection_closed, client_closed) = oneshot::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_request(&mut stream);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\n\r\n{")
                .unwrap();
            stream.flush().unwrap();
            response_sent.send(()).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            connection_closed.send(stream.read(&mut [0])).unwrap();
        });

        let manager = ExecutorManager::new(format!("http://{addr}")).unwrap();
        let archive = manager.archive_workspace(
            1,
            "http://upload.invalid/object",
            "exec",
            "",
            2048,
            "sandbox",
        );
        tokio::pin!(archive);
        tokio::select! {
            result = &mut archive => panic!("archive completed before its response finished: {result:?}"),
            sent = response_started => sent.unwrap(),
        }
        tokio::time::pause();
        tokio::time::advance(EXECUTOR_ARCHIVE_TIMEOUT).await;
        let error = archive.await.unwrap_err();
        assert!(error.is::<tokio::time::error::Elapsed>());
        match client_closed.await.unwrap() {
            Ok(0) => (),
            Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => (),
            result => panic!("archive left the transport open: {result:?}"),
        }
    }

    #[tokio::test]
    async fn executor_delete_checks_application_status_even_on_http_success() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for (status, body) in [
                (200, r#"{"status":"failed","error_msg":"sensitive"}"#),
                (200, r#"{"status":"sensitive"}"#),
                (200, r#"{"status":"unauthorized"}"#),
                (200, "false"),
                (200, r#"{"status":"success"}"#),
                (200, "true"),
                (200, r#"{"status":"not_found"}"#),
                (200, r#"{"status":"not_found"}"#),
                (403, r#"{"status":"not_found"}"#),
                (200, r#"{"status":"failed"}"#),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                read_request(&mut stream);
                write!(stream,"HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        let manager = ExecutorManager::new(format!("http://{addr}")).unwrap();
        for expected in [
            Some("failed"),
            Some("unknown"),
            Some("unauthorized"),
            Some("false"),
            None,
            None,
            Some("not_found"),
        ] {
            let result = manager.delete_executor_task("runtime", "default").await;
            if let Some(status) = expected {
                assert_eq!(
                    result.unwrap_err().to_string(),
                    format!("executor deletion failed (HTTP 200, status={status})")
                );
            } else {
                result.unwrap();
            }
        }
        for expected in [true, false, false] {
            assert_eq!(
                manager
                    .delete_project_executor("runtime", "default")
                    .await
                    .is_ok(),
                expected
            );
        }
    }

    /// The source maps `204 No Content` to `ArchiveOutcome.EMPTY_SANDBOX` only
    /// for `runtime_type="sandbox"`; any other runtime falls through to
    /// `response.json()`, whose `JSONDecodeError` becomes a failed call.
    #[tokio::test]
    async fn archive_maps_a_sandbox_204_to_the_empty_sandbox_outcome() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                read_request(&mut stream);
                stream
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .unwrap();
                stream.flush().unwrap();
            }
        });

        let manager = ExecutorManager::new(format!("http://{addr}")).unwrap();
        let sandbox = manager
            .archive_workspace(
                1,
                "http://upload.invalid/object",
                "exec",
                "",
                2048,
                "sandbox",
            )
            .await
            .unwrap();
        assert!(matches!(sandbox, ArchiveOutcome::EmptySandbox));

        let executor = manager
            .archive_workspace(
                1,
                "http://upload.invalid/object",
                "exec",
                "",
                2048,
                "executor",
            )
            .await;
        assert!(executor.is_err(), "a 204 body has no JSON to decode");
    }
}
