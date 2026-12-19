// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{AppState, ExecutionRequest, FastApiError, StatusCode, persist_build_failure};
use crate::responses::dispatch::{ChatShellJob, ConsumerState, DefaultDispatchJob};

pub(super) async fn enqueue_chat_shell(
    state: &AppState,
    target_url: Option<&str>,
    request: ExecutionRequest,
    request_id: &str,
) -> Result<(), FastApiError> {
    let (task_id, subtask_id) = (request.task_id, request.subtask_id);
    let Some(url) = target_url else {
        let message = "Chat Shell dispatch requires a target URL";
        persist_build_failure(state, task_id, subtask_id, message, Some("dispatch_error")).await;
        return Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            message,
        ));
    };
    let job = DefaultDispatchJob::ChatShell(Box::new(ChatShellJob {
        task_id,
        subtask_id,
        consumer: ConsumerState::from_app(state),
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
    state: &AppState,
    job: DefaultDispatchJob,
    task_id: i64,
    subtask_id: i64,
    message: &str,
) -> Result<(), FastApiError> {
    if !state.responses_dispatch.submit(job) {
        persist_build_failure(state, task_id, subtask_id, message, Some("dispatch_error")).await;
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            message,
        ));
    }
    Ok(())
}
