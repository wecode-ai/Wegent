// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Graceful shutdown state shared by the process and the preStop endpoint.

use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde::Serialize;
use tokio::sync::{Notify, OnceCell};

const SHUTDOWN_STATE_KEY: &str = "wegent:shutdown_state";
const SHUTDOWN_STATE_TTL_SECONDS: u64 = 120;

#[derive(Serialize)]
struct ShutdownStateNotice {
    shutting_down: bool,
    timestamp: f64,
}

#[derive(Default)]
pub(crate) struct ShutdownState {
    started_at: OnceLock<Instant>,
    notice: OnceCell<()>,
    notify: Notify,
}

impl ShutdownState {
    pub(crate) fn is_shutting_down(&self) -> bool {
        self.started_at.get().is_some()
    }

    pub(crate) async fn wait(&self) {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_shutting_down() {
            return;
        }
        notified.await;
    }

    pub(crate) fn duration_seconds(&self) -> Option<f64> {
        self.started_at
            .get()
            .map(|started_at| started_at.elapsed().as_secs_f64())
    }

    /// `ShutdownManager.initiate_shutdown` process-local half: flip the flag
    /// once, mirroring the manager's locked check-then-set. Returns `true`
    /// only for the call that actually initiated the shutdown; later callers
    /// take the source's "Shutdown already initiated" early return.
    pub(crate) fn initiate(&self) -> bool {
        let initiated = self.started_at.set(Instant::now()).is_ok();
        if initiated {
            self.notify.notify_waiters();
        }
        initiated
    }

    pub(crate) async fn start_and_publish(&self, redis: Option<&RedisService>) {
        self.initiate();
        self.notice
            .get_or_init(|| async {
                let Some(redis) = redis else {
                    return;
                };
                let notice = ShutdownStateNotice {
                    shutting_down: true,
                    timestamp: SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_or(0.0, |elapsed| elapsed.as_secs_f64()),
                };
                let payload = serde_json::to_string(&notice).expect("finite shutdown timestamp");
                if let Err(error) = redis
                    .set_with(
                        SHUTDOWN_STATE_KEY,
                        payload,
                        SetOptions::default()
                            .with_expiration(SetExpiration::Seconds(SHUTDOWN_STATE_TTL_SECONDS)),
                    )
                    .await
                {
                    tracing::warn!(%error, "failed to publish shutdown state to Redis");
                }
            })
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initiate_flips_the_flag_exactly_once() {
        let state = ShutdownState::default();
        assert!(!state.is_shutting_down());
        assert!(state.initiate());
        assert!(state.is_shutting_down());
        assert!(!state.initiate());
        assert!(state.is_shutting_down());
    }

    #[test]
    fn shutdown_notice_serializes_like_orjson() {
        let notice = ShutdownStateNotice {
            shutting_down: true,
            timestamp: 1791810453.1906633,
        };
        assert_eq!(
            serde_json::to_string(&notice).unwrap(),
            r#"{"shutting_down":true,"timestamp":1791810453.1906633}"#
        );
    }
}
