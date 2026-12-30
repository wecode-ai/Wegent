// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! One queued video poll reservation per subtask, shared by recovery and polling.

use crate::VideoJobs;
use anyhow::Result;
use brz_schedule::Lease;

fn key(subtask_id: i64) -> String {
    format!("video_poll_scheduled:{subtask_id}")
}

pub(super) async fn acquire(state: &VideoJobs, subtask_id: i64) -> Result<Option<String>> {
    let token = wegent_celery::uuid4();
    let seconds = super::interval().max(super::setting("VIDEO_POLL_SCHEDULE_LEASE_SECONDS", 10));
    let locks = state.background_jobs.locks()?;
    let lease = locks
        .try_acquire(
            &key(subtask_id),
            &token,
            (seconds as u64).saturating_mul(1000),
        )
        .await?;
    Ok(lease.map(|lease| lease.token))
}

pub(super) async fn release(state: &VideoJobs, subtask_id: i64, token: &str) {
    if token.is_empty() {
        return;
    }
    let lease = Lease {
        key: key(subtask_id),
        token: token.to_owned(),
        expires_at_ms: 0,
    };
    let released: Result<bool> =
        async { Ok(state.background_jobs.locks()?.release(&lease).await?) }.await;
    if let Err(error) = released {
        tracing::warn!(subtask_id, %error, "could not release video poll reservation");
    }
}
