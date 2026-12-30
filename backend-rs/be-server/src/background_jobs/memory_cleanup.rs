//! Post-commit task memory cleanup across large deletion bursts.

use crate::background_jobs::BackgroundJobsClient;
use std::{sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};
use wegent_execution_request::memory_context::{
    self, TaskMemoryCleanupOutcome, TaskMemoryCleanupProgress,
};

use super::{BackgroundJobRegistry, Completion, SubmitResult};
use crate::responses::dispatch::DispatchJob;

const JOB: &str = "memory.cleanup_deleted_task";
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize, Serialize)]
pub(crate) struct Cleanup {
    owner: i64,
    task_id: i64,
    #[serde(default)]
    progress: TaskMemoryCleanupProgress,
}

impl Cleanup {
    pub(crate) fn new(owner: i64, task_id: i64) -> Self {
        Self {
            owner,
            task_id,
            progress: TaskMemoryCleanupProgress::default(),
        }
    }
}

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    http: brz_http::Client,
    enabled: bool,
) -> anyhow::Result<()> {
    if !enabled {
        return Ok(());
    }
    registry.register_outcome(JOB, move |_, payload| {
        let http = http.clone();
        async move {
            let mut cleanup: Cleanup = serde_json::from_value(payload)?;
            if !memory_context::enabled() || !run_slice(&http, &mut cleanup).await? {
                return Ok(Completion::Success(serde_json::Value::Null));
            }
            // Keep newly discovered work durable and give other tasks a turn.
            Ok(Completion::ContinueAt {
                run_at_ms: chrono::Utc::now().timestamp_millis()
                    + 30_000
                    + cleanup.task_id.rem_euclid(30_000),
                payload: Some(serde_json::to_value(cleanup)?),
            })
        }
    })?;
    registry.timeout(JOB, Some(CLEANUP_TIMEOUT + Duration::from_secs(5)))?;
    registry.dedicated_worker(JOB, 4)
}

pub(crate) async fn enqueue(
    background_jobs: &BackgroundJobsClient,
    responses_dispatch: &Arc<crate::responses::dispatch::ResponsesDispatch>,
    owner: i64,
    task_id: i64,
) {
    if !memory_context::enabled() {
        return;
    }
    if background_jobs.is_enabled(JOB) {
        let submission = background_jobs.submit(
            JOB,
            Cleanup::new(owner, task_id),
            None,
            Some(format!("{owner}:{task_id}")),
        );
        if tokio::time::timeout(Duration::from_millis(250), submission)
            .await
            .is_ok_and(|result| {
                matches!(result, Ok(SubmitResult::Inserted | SubmitResult::Existing))
            })
        {
            return;
        }
        tracing::warn!(task_id, "could not schedule durable memory cleanup");
    }
    // Retain the in-process path when the scheduler is disabled or temporarily unavailable.
    responses_dispatch.submit(DispatchJob::MemoryCleanup { owner, task_id });
}

/// Returns true when a time slice ended after making forward progress.
pub(crate) async fn run_slice(
    http: &brz_http::Client,
    cleanup: &mut Cleanup,
) -> anyhow::Result<bool> {
    match tokio::time::timeout(
        CLEANUP_TIMEOUT,
        memory_context::cleanup_task_memories(
            http,
            cleanup.owner,
            cleanup.task_id,
            &mut cleanup.progress,
        ),
    )
    .await
    {
        Ok(TaskMemoryCleanupOutcome::Complete) => Ok(false),
        Ok(TaskMemoryCleanupOutcome::Retry) => anyhow::bail!("task memory cleanup incomplete"),
        Err(_) if cleanup.progress.made_progress() => Ok(true),
        Err(_) => anyhow::bail!("task memory cleanup timed out without making progress"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dedicated_queue_registration_requires_enabled_memory() -> anyhow::Result<()> {
        let mysql =
            crate::migrations::connect("mysql://root@127.0.0.1:1/unused?ssl-mode=disabled")?;
        let state = crate::app_test_support::app(mysql);
        for enabled in [false, true] {
            let mut registry = BackgroundJobRegistry::default();
            register(&mut registry, state.attachment_http.clone(), enabled)?;
            assert_eq!(registry.registered_names().any(|name| name == JOB), enabled);
        }
        Ok(())
    }
}
