// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::sync::Arc;

use anyhow::{Context, Result};
use serde_json::Value;
use wegent_protocol::dispatch::ExecutionRequest;
use wegent_video_jobs::{FinishExecution, VideoJobs};

use crate::AppState;
use crate::internal_callback::{self, completion};
use crate::responses::dispatch::DispatchResources;
use crate::task_view_state::CompletionHooks;

pub use wegent_video_jobs::{
    DefaultVideoExtensions, POLL, Poll, RECOVERY, VideoArtifact, VideoExtensions, VideoResult,
    VideoStatus,
};

pub(crate) fn services(app: &AppState) -> VideoJobs {
    let recovery_mode = app.recovery_mode;
    VideoJobs {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        auth: app.auth.clone(),
        task_store: Arc::clone(&app.task_store),
        background_jobs: app.background_jobs.clone(),
        entity_resolvers: app.entity_resolvers.clone(),
        celery: app.celery.clone(),
        attachment_upload: Arc::clone(&app.attachment_upload),
        video_extensions: Arc::clone(&app.video_extensions),
        model_config: super::execution::model_config,
        index_poll_completion: Box::new(move |redis, task_id, subtask_id| {
            Box::pin(async move {
                internal_callback::recovery::track(recovery_mode, &redis, task_id, subtask_id, None)
                    .await
            })
        }),
    }
}

pub(crate) async fn dispatch(app: &DispatchResources, request: &ExecutionRequest) -> Result<()> {
    // Research jobs share this entry point but never register a video stream.
    let _stream = (request.model_config["modelType"] == "video")
        .then(|| app.shutdown.register(request.subtask_id));
    wegent_video_jobs::dispatch(&app.video, request, app.hooks.as_ref()).await
}

#[async_trait::async_trait]
impl FinishExecution for CompletionHooks {
    async fn finish(
        &self,
        task_id: i64,
        subtask_id: i64,
        status: &str,
        result: Option<&Value>,
        error: Option<&str>,
    ) -> Result<bool> {
        let redis = self
            .mutations
            .views
            .redis
            .as_ref()
            .context("Polling execution requires Redis")?;
        let context = self.completion(redis);
        let committed = completion::complete_terminal(
            &context, task_id, subtask_id, status, result, error, None, None, None,
        )
        .await?;
        Ok(committed.is_some())
    }
}
