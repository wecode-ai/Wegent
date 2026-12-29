// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    DispatchResources, ExecutionRequest, FastApiError, StatusCode, background,
    persist_build_failure,
};
use crate::responses::dispatch::DefaultDispatchJob;
use std::sync::Arc;

pub(super) async fn validate_response_mode(
    state: &Arc<DispatchResources>,
    request: &ExecutionRequest,
    stream: bool,
    background: bool,
) -> Result<(), FastApiError> {
    if stream && !background {
        let message = "Streaming is not supported for video generation. Use stream=false and poll GET /api/v1/responses/{id}.";
        persist_build_failure(
            &state.hooks,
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
    state: &Arc<DispatchResources>,
    request: ExecutionRequest,
) -> Result<(), FastApiError> {
    let (task_id, subtask_id) = (request.task_id, request.subtask_id);
    let job = DefaultDispatchJob::Video {
        app: Arc::downgrade(state),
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
