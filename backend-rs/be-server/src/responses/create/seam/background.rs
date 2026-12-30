// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{DispatchResources, ExecutionRequest, FastApiError, StatusCode, persist_build_failure};
use crate::responses::dispatch::{ChatShellJob, ConsumerState, DefaultDispatchJob};
use std::sync::Arc;

pub(super) async fn enqueue_chat_shell(
    state: &Arc<DispatchResources>,
    target_url: Option<&str>,
    request: ExecutionRequest,
    request_id: &str,
) -> Result<(), FastApiError> {
    let (task_id, subtask_id) = (request.task_id, request.subtask_id);
    let Some(url) = target_url else {
        let message = "Chat Shell dispatch requires a target URL";
        persist_build_failure(
            &state.hooks,
            task_id,
            subtask_id,
            message,
            Some("dispatch_error"),
        )
        .await;
        return Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            message,
        ));
    };
    let job = DefaultDispatchJob::ChatShell(Box::new(ChatShellJob {
        task_id,
        subtask_id,
        consumer: ConsumerState::from_dispatch(state),
        target_url: url.to_owned(),
        request,
        request_id: request_id.to_owned(),
        forward: false,
        start_data: serde_json::Value::Null,
        created_task: None,
    }));
    enqueue(
        state,
        job,
        task_id,
        subtask_id,
        "Could not queue Chat Shell execution",
    )
    .await
}

pub(super) async fn enqueue(
    state: &Arc<DispatchResources>,
    job: DefaultDispatchJob,
    task_id: i64,
    subtask_id: i64,
    message: &str,
) -> Result<(), FastApiError> {
    if !state.hooks.responses_dispatch.submit(job) {
        persist_build_failure(
            &state.hooks,
            task_id,
            subtask_id,
            message,
            Some("dispatch_error"),
        )
        .await;
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            message,
        ));
    }
    Ok(())
}

/// Admit a prepared non-device turn without emitting Socket.IO frames.
/// The supervisor drains SSE to persistence or hands off to the executor.
pub(crate) async fn dispatch_background_turn(
    state: &Arc<DispatchResources>,
    mut request: ExecutionRequest,
) -> Result<(), FastApiError> {
    use super::routing::{self, CommunicationMode};
    let target = super::chat_target(&request, &routing::shell_type(&request), None);
    let (task_id, subtask_id) = (request.task_id, request.subtask_id);
    if target.mode == CommunicationMode::HttpCallback {
        let url = target.url.as_deref().ok_or_else(FastApiError::internal)?;
        // Executor recovery and the running transition are handled by the job.
        let mut job = super::chat::executor_job(state, url, Box::new(request), None);
        if let DefaultDispatchJob::Executor { start, .. } = &mut job {
            *start = None;
        }
        return enqueue(
            state,
            job,
            task_id,
            subtask_id,
            "Could not queue executor dispatch",
        )
        .await;
    }
    super::recover_before_dispatch(state, &mut request, None).await?;
    if let Err(error) = super::mark_subtask_running(&state.hooks, &request).await {
        super::persist_dispatch_start_failure(&state.hooks, &request, &error).await;
        return Err(error);
    }
    if target.mode == CommunicationMode::Polling {
        return super::video::enqueue(state, request).await;
    }
    let url = target
        .url
        .as_deref()
        .map(|url| super::chat_execution_url(&request, url));
    let request_id = request.request_id.clone();
    enqueue_chat_shell(state, url.as_deref(), request, &request_id).await
}

/// Enqueue an executor turn with its websocket start event after admission.
pub(crate) async fn dispatch_scheduled_executor(
    state: &Arc<DispatchResources>,
    prepared: Result<ExecutionRequest, FastApiError>,
    task_id: i64,
    subtask_id: i64,
) -> Result<(), FastApiError> {
    use super::routing::{self, CommunicationMode};
    let job = prepared.and_then(|request| {
        let target = super::chat_target(&request, &routing::shell_type(&request), None);
        if target.mode != CommunicationMode::HttpCallback {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "Expected a coding executor",
            ));
        }
        let url = target.url.as_deref().ok_or_else(FastApiError::internal)?;
        Ok(super::chat::executor_job(
            state,
            url,
            Box::new(request),
            None,
        ))
    });
    match job {
        Ok(job) => {
            enqueue(
                state,
                job,
                task_id,
                subtask_id,
                "Could not queue executor dispatch",
            )
            .await
        }
        Err(error) => {
            persist_build_failure(
                &state.hooks,
                task_id,
                subtask_id,
                "Could not prepare executor dispatch",
                Some("dispatch_error"),
            )
            .await;
            Err(error)
        }
    }
}
