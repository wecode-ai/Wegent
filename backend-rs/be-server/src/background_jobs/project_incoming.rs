// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cross-process wake-ups from the Python-owned webhook and MCP entry points.
//! Never inspect provider APIs here. Missing notifications are recoverable
//! from the committed incoming events by the same scheduler.

use super::{AutomationGateway, scheduler};
use crate::background_jobs::BackgroundJobsClient;
use crate::cloud_projects::issue_creation::delivery::submit_event;
use brz_redis::RedisService;
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::Mutex;

pub(crate) const RECOVER: &str = "project_native_events";
const CHANNEL: &str = "wegent:project:incoming:v1";

#[derive(Default)]
pub(crate) struct NativeEvents {
    pub(crate) sender: crate::cloud_projects::issue_creation::delivery::Queue<String>,
    cursor: Mutex<scheduler::NativeRecovery>,
    pub(super) generated_prefix: std::sync::OnceLock<bool>,
}

pub(crate) fn start(
    jobs: &BackgroundJobsClient,
    redis: Option<&RedisService>,
    shutdown: &Arc<crate::shutdown_state::ShutdownState>,
    events: &Arc<NativeEvents>,
) {
    if !jobs.configuration().worker_enabled
        || !(jobs.is_enabled(RECOVER) || jobs.is_enabled(super::ALL_INCOMING))
    {
        return;
    }
    let Some(redis) = redis.cloned() else {
        return;
    };
    let shutdown = shutdown.clone();
    let events = Arc::downgrade(events);
    tokio::spawn(async move {
        tokio::select! {
            _ = shutdown.wait() => (),
            _ = listen(events, redis) => (),
        }
    });
}

async fn listen(events: Weak<NativeEvents>, redis: RedisService) {
    let mut delay = Duration::from_millis(250);
    while events.strong_count() > 0 {
        if let Ok(mut subscription) = redis.subscribe(CHANNEL).await {
            delay = Duration::from_millis(250);
            while let Ok(Some(message)) = subscription.next_message().await {
                let Some(events) = events.upgrade() else {
                    return;
                };
                deliver(&events.sender, &message.payload);
            }
            let _ = subscription.close().await;
        }
        tracing::warn!("Project event subscription unavailable; committed events remain queued");
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(30));
    }
}

fn deliver(
    issue_events: &crate::cloud_projects::issue_creation::delivery::Queue<String>,
    payload: &[u8],
) {
    if payload.len() > 8192 {
        return;
    }
    let Ok(ids) = serde_json::from_slice::<Vec<&str>>(payload) else {
        return;
    };
    if ids.len() > 64 {
        return;
    }
    for id in ids {
        if !id.is_empty() && id.len() <= 64 {
            submit_event(issue_events, id.to_owned());
        }
    }
}

pub(crate) async fn process(gateway: &AutomationGateway, id: &str) {
    if let Err(error) = scheduler::process_native(&gateway.scheduler(), id).await {
        tracing::warn!(%error,"Project event wake-up deferred to durable recovery");
    }
}

pub(super) async fn recover(
    gateway: &AutomationGateway,
    shutdown: &crate::shutdown_state::ShutdownState,
) -> anyhow::Result<usize> {
    let scheduler = gateway.scheduler();
    let events = &gateway.events;
    let Some(sender) = events.sender.get() else {
        return Ok(0);
    };
    let Ok(mut cursor) = events.cursor.try_lock() else {
        return Ok(0);
    };
    // Bound work per invocation even when writers keep appending events.
    // Each range keeps its own cursor across invocations.
    const MAX_NATIVE_PAGES: usize = 8;
    cursor.index_outstanding(&scheduler).await?;
    let mut batch = cursor.reassigned(&scheduler).await?;
    let mut submitted = 0;
    for _ in 0..MAX_NATIVE_PAGES {
        batch.extend(cursor.ready(&scheduler).await?);
        for id in batch.drain(..) {
            // A full channel defers this page, never the next periodic tick.
            // The live Redis reader remains nonblocking.
            tokio::select! {
                _ = shutdown.wait() => return Ok(submitted),
                result = sender.send(id) => {
                    if result.is_err() {
                        return Ok(submitted);
                    }
                    submitted += 1;
                }
            }
        }
        if !cursor.has_more() {
            break;
        }
        tokio::task::yield_now().await;
    }
    Ok(submitted)
}
