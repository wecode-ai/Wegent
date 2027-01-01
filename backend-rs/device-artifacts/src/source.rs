// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::models::{ArtifactQuery, DeclareRequest, MAX_FILE_BYTES, Source, valid_workspace_root};
use crate::DeviceArtifactState;
use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use wegent_http_compat::FastApiError;

pub(super) fn validate_declared_root(
    authoritative: &str,
    declared: &str,
) -> Result<(), FastApiError> {
    if !valid_workspace_root(authoritative) || authoritative != declared {
        return Err(FastApiError::forbidden(
            "Artifact workspace does not match its Task execution",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
struct Workspace {
    workspace_root: String,
}

pub(super) async fn device_workspace_root(
    state: &DeviceArtifactState,
    user_id: i64,
    device: &str,
    query: &ArtifactQuery,
) -> Result<String, FastApiError> {
    let result = wegent_devices::device_command::task_artifact(
        state.command_services(),
        user_id,
        device,
        serde_json::to_value(query).map_err(super::internal)?,
    )
    .await?;
    if !result.success {
        return Err(super::repository::source_unavailable());
    }
    let workspace: Workspace = serde_json::from_value(result.stdout).map_err(super::internal)?;
    if !valid_workspace_root(&workspace.workspace_root) {
        return Err(super::repository::source_unavailable());
    }
    Ok(workspace.workspace_root)
}

// Share the former 15s lookup and 8s read allowance, leaving 7s of the
// CLI deadline for authentication, persistence and the response.
pub(super) fn remaining_budget(elapsed: Duration) -> Result<Duration, FastApiError> {
    Duration::from_secs(23)
        .checked_sub(elapsed)
        .filter(|remaining| !remaining.is_zero())
        .ok_or_else(source_temporarily_unavailable)
}

pub(super) async fn cloud_declaration(
    state: &DeviceArtifactState,
    manager: &str,
    source: &Source,
    task_id: i64,
    subtask_id: i64,
    request: &DeclareRequest,
    is_subscription: bool,
) -> Result<Option<Vec<u8>>, FastApiError> {
    // The executor checks root_path against its immutable binding before reading.
    // Path equality also accepts aliases, so only canonical Unix spelling can
    // stand in for the exact string comparison performed by root discovery.
    let root = &request.workspace_root;
    let canonical_unix = root
        .strip_prefix('/')
        .is_some_and(|path| path.split('/').all(|part| !matches!(part, "" | "." | "..")));
    let started = Instant::now();
    let query = || ArtifactQuery::new(source, task_id, subtask_id);
    let check_root = async || {
        let authoritative = workspace_root_via_manager(
            state,
            manager,
            source,
            &query(),
            remaining_budget(started.elapsed())?.min(Duration::from_secs(15)),
        )
        .await?;
        validate_declared_root(&authoritative, root)
    };
    // Oversized declarations never reach the executor's file check. Validate
    // ownership first so an invalid binding still takes precedence over 413.
    let check_on_read =
        is_subscription && canonical_unix && request.file_size <= MAX_FILE_BYTES as u64;
    if !check_on_read {
        check_root().await?;
        if !is_subscription {
            return Ok(None);
        }
    }
    let snapshot = super::files::subscription_snapshot(
        state,
        manager,
        source,
        query(),
        request,
        remaining_budget(started.elapsed())?,
    )
    .await;
    // A missing binding/runtime and a rejected file can share a proxy status.
    // Recover the precise declaration error without ever retrying the file.
    if check_on_read
        && let Err(error) = &snapshot
        && matches!(error.status().as_u16(), 403 | 404 | 502)
    {
        check_root().await?;
    }
    snapshot.map(Some)
}

pub(super) async fn workspace_root_via_manager(
    state: &DeviceArtifactState,
    manager: &str,
    source: &Source,
    query: &ArtifactQuery,
    timeout: Duration,
) -> Result<String, FastApiError> {
    let response = manager_artifact_request(state, manager, source, query, timeout).await?;
    if !response.status().is_success() {
        return Err(upstream_unavailable(response.status().as_u16()));
    }
    let workspace: Workspace = response
        .json()
        .await
        .map_err(|_| super::repository::source_unavailable())?;
    if !valid_workspace_root(&workspace.workspace_root) {
        return Err(super::repository::source_unavailable());
    }
    Ok(workspace.workspace_root)
}

/// Query sent to executor-manager's artifact proxy: the container query plus
/// the executor whose runtime owns the workspace.
#[derive(Serialize)]
pub(super) struct ManagerArtifactQuery<'a> {
    binding_id: &'a str,
    task_id: &'a str,
    subtask_id: &'a str,
    executor_name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    executor_namespace: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    root_path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset: Option<usize>,
}

impl<'a> ManagerArtifactQuery<'a> {
    pub(super) fn new(source: &'a Source, query: &'a ArtifactQuery) -> Self {
        Self {
            binding_id: &query.binding_id,
            task_id: &query.task_id,
            subtask_id: &query.subtask_id,
            executor_name: &source.executor_name,
            executor_namespace: (!source.executor_namespace.is_empty())
                .then_some(source.executor_namespace.as_str()),
            root_path: query.root_path.as_deref(),
            path: query.path.as_deref(),
            offset: query.offset,
        }
    }
}

pub(super) fn manager_url() -> String {
    std::env::var("EXECUTOR_MANAGER_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            wegent_executor_manager::executor_manager::DEFAULT_EXECUTOR_MANAGER_URL.to_owned()
        })
}

/// Read an artifact through executor-manager instead of the container address.
pub(super) async fn manager_artifact_request(
    state: &DeviceArtifactState,
    manager: &str,
    source: &Source,
    query: &ArtifactQuery,
    timeout: Duration,
) -> Result<brz_http::Response, FastApiError> {
    state
        .attachment_http
        .get(format!(
            "{}/executor-manager/executor/workspace/artifact",
            manager.trim_end_matches('/'),
        ))
        .map_err(|_| super::repository::source_unavailable())?
        .query(&ManagerArtifactQuery::new(source, query))
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| source_temporarily_unavailable())
}

fn upstream_unavailable(status: u16) -> FastApiError {
    match status {
        502..=504 => source_temporarily_unavailable(),
        _ => super::repository::source_unavailable(),
    }
}

fn source_temporarily_unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Artifact execution source is temporarily unavailable",
    )
}
