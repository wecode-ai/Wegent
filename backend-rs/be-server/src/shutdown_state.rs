// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Graceful shutdown state shared by the process and the preStop endpoint.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde::Serialize;
use tokio::sync::{Mutex, watch};

const SHUTDOWN_STATE_KEY: &str = "wegent:shutdown_state";
const SHUTDOWN_STATE_TTL_SECONDS: u64 = 120;

#[derive(Serialize)]
struct ShutdownStateNotice {
    shutting_down: bool,
    timestamp: f64,
}

impl ShutdownStateNotice {
    async fn sample() -> std::io::Result<Self> {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0.0, |elapsed| elapsed.as_secs_f64());
        Ok(Self {
            shutting_down: true,
            timestamp,
        })
    }
}

#[derive(Default)]
struct State {
    cycle: Option<Arc<Instant>>,
    terminating: bool,
    streams: HashMap<i64, usize>,
}

pub(crate) struct ShutdownState {
    state: watch::Sender<State>,
    // Serialize the notice and cancellation writes with reset. Never hold
    // this lock while waiting for streams, or a reset could not wake waiters.
    published: Mutex<bool>,
}

impl Default for ShutdownState {
    fn default() -> Self {
        Self {
            state: watch::Sender::new(State::default()),
            published: Mutex::new(false),
        }
    }
}

/// Socket.IO workers can outlive their senders. Stop them on every gateway
/// exit, including failed binds and cancellation, without publishing to Redis.
pub(crate) struct GatewayWorkers<'a>(&'a ShutdownState);

impl Drop for GatewayWorkers<'_> {
    fn drop(&mut self) {
        if !self.0.is_terminating() {
            self.0.begin(true);
        }
    }
}

pub(crate) struct ActiveStream {
    shutdown: Arc<ShutdownState>,
    id: i64,
}

impl Drop for ActiveStream {
    fn drop(&mut self) {
        self.shutdown.state.send_modify(|state| {
            if let Some(count) = state.streams.get_mut(&self.id) {
                *count -= 1;
                if *count == 0 {
                    state.streams.remove(&self.id);
                }
            }
        });
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Drain {
    Empty,
    Completed(f64),
    Timeout { remaining: usize, elapsed: f64 },
}

pub(crate) fn graceful_timeout() -> u64 {
    wegent_backend_config::env_or_dotenv("GRACEFUL_SHUTDOWN_TIMEOUT")
        .and_then(|value| value.parse().ok())
        .unwrap_or(600)
}

impl ShutdownState {
    pub(crate) fn is_shutting_down(&self) -> bool {
        self.state.borrow().cycle.is_some()
    }

    pub(crate) fn gateway_workers(&self) -> GatewayWorkers<'_> {
        GatewayWorkers(self)
    }

    // A manual drain is reversible. Only gateway termination stops workers.
    pub(crate) async fn wait(&self) {
        let mut changes = self.state.subscribe();
        let _ = changes.wait_for(|state| state.terminating).await;
    }

    pub(crate) fn is_terminating(&self) -> bool {
        self.state.borrow().terminating
    }

    pub(crate) fn duration_seconds(&self) -> Option<f64> {
        self.state
            .borrow()
            .cycle
            .as_ref()
            .map(|start| start.elapsed().as_secs_f64())
    }

    pub(crate) fn active_streams(&self) -> usize {
        self.state.borrow().streams.len()
    }

    // Existing connections can dispatch new work during draining. Retries
    // sharing one subtask ID must not unregister another attempt on drop.
    pub(crate) fn register(self: &Arc<Self>, id: i64) -> ActiveStream {
        self.state
            .send_modify(|state| *state.streams.entry(id).or_default() += 1);
        ActiveStream {
            shutdown: self.clone(),
            id,
        }
    }

    #[cfg(test)]
    pub(crate) fn initiate(&self) -> bool {
        self.begin(true).0
    }

    fn begin(&self, terminating: bool) -> (bool, Arc<Instant>) {
        let mut cycle = None;
        let mut first = false;
        self.state.send_modify(|state| {
            state.terminating |= terminating;
            first = state.cycle.is_none();
            cycle = Some(
                state
                    .cycle
                    .get_or_insert_with(|| Arc::new(Instant::now()))
                    .clone(),
            );
        });
        (first, cycle.expect("cycle initialized"))
    }

    pub(crate) async fn reset(&self) -> Option<bool> {
        let mut published = self.published.lock().await;
        if self.is_terminating() {
            return None;
        }
        // Keep live registrations for the next shutdown. Never DEL a shared
        // Redis notice: other pods may be shutting down independently.
        let was_active = self
            .state
            .send_if_modified(|state| state.cycle.take().is_some());
        *published = false;
        Some(was_active)
    }

    pub(crate) async fn start_and_publish(
        &self,
        redis: Option<&RedisService>,
        terminating: bool,
    ) -> (bool, Arc<Instant>) {
        let mut published = self.published.lock().await;
        let cycle = self.begin(terminating);
        if !*published {
            if let Some(redis) = redis {
                let notice = match ShutdownStateNotice::sample().await {
                    Ok(notice) => notice,
                    Err(error) => {
                        tracing::warn!(%error, "failed to sample shutdown notice timestamp");
                        return cycle;
                    }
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
            }
            *published = true;
        }
        cycle
    }

    pub(crate) async fn drain(
        &self,
        redis: Option<&RedisService>,
        timeout: u64,
        terminating: bool,
    ) -> Drain {
        let (_, cycle) = self.start_and_publish(redis, terminating).await;
        let mut changes = self.state.subscribe();
        let done = |state: &State| {
            state.streams.is_empty()
                || state
                    .cycle
                    .as_ref()
                    .is_none_or(|current| !Arc::ptr_eq(current, &cycle))
        };
        if done(&changes.borrow()) {
            return Drain::Empty;
        }
        if tokio::time::timeout(Duration::from_secs(timeout), changes.wait_for(done))
            .await
            .is_ok()
        {
            return Drain::Completed(cycle.elapsed().as_secs_f64());
        }
        let _lock = self.published.lock().await;
        let ids = {
            let state = self.state.borrow();
            if done(&state) {
                return Drain::Completed(cycle.elapsed().as_secs_f64());
            }
            state.streams.keys().copied().collect::<Vec<_>>()
        };
        for &id in &ids {
            wegent_execution_runtime::stream_state::cancel_stream(redis, id).await;
        }
        Drain::Timeout {
            remaining: ids.len(),
            elapsed: cycle.elapsed().as_secs_f64(),
        }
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

    #[tokio::test]
    async fn shutdown_redis_notice_is_once_per_cycle_and_timeout_targets_live_ids() {
        let fixture = crate::sql_test_support::redis_lease::RedisLease::start().await;
        let redis = RedisService::single(fixture.address.clone()).await.unwrap();
        let state = Arc::new(ShutdownState::default());
        let _active = state.register(41);
        drop(state.register(42));
        state.start_and_publish(Some(&redis), false).await;
        let first: String = redis.get(SHUTDOWN_STATE_KEY).await.unwrap().unwrap();
        let notice: serde_json::Value = serde_json::from_str(&first).unwrap();
        assert_eq!(notice["shutting_down"], true);
        assert!(notice["timestamp"].is_number());
        redis.set(SHUTDOWN_STATE_KEY, "other-pod").await.unwrap();
        assert!(matches!(
            state.drain(Some(&redis), 0, false).await,
            Drain::Timeout { remaining: 1, .. }
        ));
        let cancelled: Option<String> = redis.get("chat:cancel:41").await.unwrap();
        assert_eq!(cancelled.as_deref(), Some("true"));
        let finished: Option<String> = redis.get("chat:cancel:42").await.unwrap();
        assert!(finished.is_none());
        assert_eq!(state.reset().await, Some(true));
        let retained: String = redis.get(SHUTDOWN_STATE_KEY).await.unwrap().unwrap();
        assert_eq!(retained, "other-pod");
        state.start_and_publish(Some(&redis), false).await;
        let current: String = redis.get(SHUTDOWN_STATE_KEY).await.unwrap().unwrap();
        assert_ne!(current, retained);
    }

    #[tokio::test]
    async fn notice_clock_preserves_fractional_epoch_seconds_without_starting_shutdown() {
        let notice = ShutdownStateNotice::sample().await.unwrap();
        assert!(notice.shutting_down);
        assert!(notice.timestamp.is_finite() && notice.timestamp > 0.0);
        let encoded = serde_json::to_string(&notice).unwrap();
        assert!(encoded.contains(&format!(
            r#""timestamp":{}"#,
            serde_json::to_string(&notice.timestamp).unwrap()
        )));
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
