// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Routing and dispatch admission for existing chat turns.

use serde_json::json;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

use crate::http_compat::FastApiError;
use crate::internal_callback::emitter::CreatedTask;
use crate::responses::dispatch::DispatchResources;
use crate::responses::dispatch::{
    ChatShellJob, ConsumerState, DefaultDispatchJob, ExecutorDispatchBody, start_event,
};

use super::super::{dispatch::ExecutionRequest, executor_client, routing};

pub(super) fn chat_target(
    request: &ExecutionRequest,
    shell: &str,
    device_id: Option<&str>,
) -> routing::ExecutionTarget {
    routing::route(&routing::RouteInputs {
        shell_type: shell,
        chat_shell_mode: &routing::chat_shell_mode(),
        chat_shell_url: &super::chat_shell_url(),
        executor_manager_url: &super::executor_manager_url(),
        device_id,
        model_is_video: request.model_config["modelType"].as_str() == Some("video"),
        model_protocol: request.model_config["protocol"].as_str(),
    })
}

pub(super) fn executor_job(
    state: &Arc<DispatchResources>,
    target_url: &str,
    request: Box<ExecutionRequest>,
    created_task: Option<CreatedTask>,
) -> DefaultDispatchJob {
    let start = state
        .requests
        .redis
        .clone()
        .map(|redis| start_event(redis, &request, created_task));
    DefaultDispatchJob::Executor {
        consumer: Box::new(ConsumerState::from_dispatch(state)),
        task_id: request.task_id,
        subtask_id: request.subtask_id,
        user_id: request.user_id,
        message_id: request.message_id,
        url: executor_client::executor_responses_url(target_url),
        body: ExecutorDispatchBody::Recover(request),
        start,
    }
}

pub(super) fn chat_shell_job(
    state: &Arc<DispatchResources>,
    url: &str,
    request: ExecutionRequest,
    request_id: &str,
    shell: &str,
    created_task: Option<CreatedTask>,
) -> DefaultDispatchJob {
    let mut start_data = json!({"shell_type": shell});
    if !request.bot_name.trim().is_empty() {
        start_data["bot_name"] = json!(request.bot_name);
    }
    DefaultDispatchJob::ChatShell(Box::new(ChatShellJob {
        task_id: request.task_id,
        subtask_id: request.subtask_id,
        consumer: ConsumerState::from_dispatch(state),
        target_url: super::chat_execution_url(&request, url),
        request,
        request_id: request_id.to_owned(),
        forward: true,
        start_data,
        created_task,
    }))
}

/// Acceptance distinguishes a manager-owned execution from a local stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PipelineAcceptance {
    ExecutorManager,
    Stream,
}

/// The caller reserves capacity and commits the child claim before submitting.
pub(crate) struct PreparedPipelineDispatch {
    job: DefaultDispatchJob,
    owner: PipelineAcceptance,
}

impl PreparedPipelineDispatch {
    pub(crate) fn new(
        state: &Arc<DispatchResources>,
        mut request: ExecutionRequest,
        device_id: Option<&str>,
        created_task: Option<CreatedTask>,
    ) -> Result<Self, FastApiError> {
        let shell = routing::shell_type(&request);
        let target = chat_target(&request, &shell, device_id);
        let request_id = format!("pipeline-{}-{}", request.task_id, request.subtask_id);
        request.request_id.clone_from(&request_id);
        let is_video = request.model_config["modelType"] == "video";
        if is_video && target.mode == routing::CommunicationMode::Polling {
            return Ok(Self {
                job: DefaultDispatchJob::Video {
                    app: Arc::downgrade(state),
                    request: Box::new(request),
                },
                owner: PipelineAcceptance::ExecutorManager,
            });
        }
        let url = target.url.as_deref().ok_or_else(FastApiError::internal)?;
        let (job, owner) = match target.mode {
            routing::CommunicationMode::Sse | routing::CommunicationMode::Inprocess => (
                chat_shell_job(state, url, request, &request_id, &shell, created_task),
                PipelineAcceptance::Stream,
            ),
            // Every non-streaming target is manager-owned, matching the
            // pipeline's original routing decision.
            _ => (
                executor_job(state, url, Box::new(request), created_task),
                PipelineAcceptance::ExecutorManager,
            ),
        };
        Ok(Self { job, owner })
    }

    pub(crate) async fn submit(
        self,
        permit: mpsc::Permit<'_, DefaultDispatchJob>,
    ) -> Result<PipelineAcceptance, String> {
        let (accepted, acknowledgement) = oneshot::channel();
        permit.send(DefaultDispatchJob::Pipeline(Box::new(self.job), accepted));
        acknowledgement
            .await
            .map_err(|_| "Pipeline dispatch worker exited before acknowledgement".to_owned())??;
        Ok(self.owner)
    }
}
