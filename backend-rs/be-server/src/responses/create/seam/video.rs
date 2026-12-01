// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    AppState, ExecutionRequest, FastApiError, StatusCode, background, persist_build_failure,
};
use crate::responses::dispatch::DefaultDispatchJob;

pub(super) async fn validate_response_mode(
    state: &AppState,
    request: &ExecutionRequest,
    stream: bool,
    background: bool,
) -> Result<(), FastApiError> {
    if stream && !background {
        let message = "Streaming is not supported for video generation. Use stream=false and poll GET /api/v1/responses/{id}.";
        persist_build_failure(
            state,
            request.task_id,
            request.subtask_id,
            message,
            Some("streaming_not_supported"),
        )
        .await;
        return Err(FastApiError::detail(StatusCode::BAD_REQUEST, message));
    }
    Ok(())
}

pub(super) async fn enqueue(
    state: &AppState,
    request: ExecutionRequest,
) -> Result<(), FastApiError> {
    let (task_id, subtask_id) = (request.task_id, request.subtask_id);
    let job = DefaultDispatchJob::Video {
        app: state.completion_app.get().cloned().unwrap_or_default(),
        request: Box::new(request),
    };
    background::enqueue(
        state,
        job,
        task_id,
        subtask_id,
        "Could not queue video generation",
    )
    .await
}
