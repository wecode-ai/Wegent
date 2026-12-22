// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Cross-process wake-ups from the Python-owned webhook and MCP entry points.
//! Never inspect provider APIs here. Missing notifications are recoverable
//! from the committed incoming events by the same scheduler.

use super::{AppState, AutomationGateway, scheduler};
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

pub(crate) fn start(state: &Arc<AppState>) {
    let jobs = &state.background_jobs;
    if !jobs.configuration().worker_enabled
        || !(jobs.is_enabled(RECOVER) || jobs.is_enabled(super::ALL_INCOMING))
    {
        return;
    }
    let Some(redis) = state.redis.clone() else {
        return;
    };
    let shutdown = state.shutdown.clone();
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        tokio::select! {
            _ = shutdown.wait() => (),
            _ = listen(state, redis) => (),
        }
    });
}

async fn listen(state: Weak<AppState>, redis: RedisService) {
    let mut delay = Duration::from_millis(250);
    while state.strong_count() > 0 {
        if let Ok(mut subscription) = redis.subscribe(CHANNEL).await {
            delay = Duration::from_millis(250);
            while let Ok(Some(message)) = subscription.next_message().await {
                let Some(state) = state.upgrade() else { return };
                deliver(&state, &message.payload);
            }
            let _ = subscription.close().await;
        }
        tracing::warn!("Project event subscription unavailable; committed events remain queued");
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(30));
    }
}

fn deliver(state: &AppState, payload: &[u8]) {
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
            submit_event(state, id.to_owned());
        }
    }
}

pub(crate) async fn process(state: &AppState, id: &str) {
    let gateway = AutomationGateway::new(state);
    if let Err(error) = scheduler::process_native(&gateway.scheduler(), id).await {
        tracing::warn!(%error,"Project event wake-up deferred to durable recovery");
    }
}

pub(super) async fn recover(state: &AppState) -> anyhow::Result<usize> {
    let gateway = AutomationGateway::new(state);
    let scheduler = gateway.scheduler();
    let events = &state.issue_automation_events;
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
                _ = state.shutdown.wait() => return Ok(submitted),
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
