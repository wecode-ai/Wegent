// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Per-socket session state and process-local registration guards for
//! `/local-executor`.
//!
//! Source: `app/api/ws/device_namespace.py`. The Python handler keeps mutable
//! session fields (`device_id`, `reported_device_id`, `logical_device_id`,
//! `device_name`, transfer route and Runtime identity) plus two process-local
//! guards: the connect rate limiter (`_is_connection_rate_limited`, 30
//! attempts per 30 s per peer) and the registration upsert debounce
//! (`_get_recent_registration_display_name`/`_remember_registration`, 10 s).
//!
//! Both guards live in the Rust process because the namespace sessions do.
//! They are bounded: the limiter keeps only attempts inside its window and the
//! debounce expires entries after its window, so neither grows without limit.

use std::collections::{BTreeSet, HashMap};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use super::device::DeviceType;

/// Authenticated connection identity stored on the namespace socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub user_id: i64,
    pub user_name: String,
    /// `workspace_runner`, `api_key`, or `jwt`.
    pub auth_type: &'static str,
    /// Database identity only, never the credential itself.
    pub personal_key_id: Option<i64>,
    /// `users.email`, stored on the source connect session and used when the
    /// runtime relay binds the authenticated Wework identity.
    pub email: Option<String>,
}

/// `DEVICE_CONNECT_RATE_LIMIT_WINDOW_SECONDS`.
pub const CONNECT_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(30);
/// `DEVICE_CONNECT_RATE_LIMIT_MAX_ATTEMPTS`.
pub const CONNECT_RATE_LIMIT_MAX_ATTEMPTS: usize = 30;
/// `DEVICE_REGISTER_UPSERT_DEBOUNCE_SECONDS`.
pub const REGISTER_DEBOUNCE: Duration = Duration::from_secs(10);
/// Start evicting expired peers after this many keys are retained.
const MAX_RATE_LIMIT_KEYS: usize = 4096;
/// Bound on distinct devices retained by the registration debounce.
const MAX_DEBOUNCE_ENTRIES: usize = 4096;

/// The mutable part of one `/local-executor` namespace session.
#[derive(Debug, Clone, Default)]
pub struct DeviceSessionState {
    pub(super) personal_key_id: Option<i64>,
    /// Canonical route id (`device_id` in the source session).
    pub device_id: Option<String>,
    /// The executor-reported id (`reported_device_id`).
    pub reported_device_id: Option<String>,
    /// Cloud logical id (`logical_device_id`), defaults to the route id.
    pub logical_device_id: Option<String>,
    pub device_name: Option<String>,
    pub runtime_transfer_host: Option<String>,
    pub runtime_transfer_port: Option<i64>,
    pub runtime_instance_id: Option<String>,
    pub device_type: Option<DeviceType>,
    pub execution_target_id: Option<String>,
    pub registered: bool,
    last_presence_attempt: Option<std::time::Instant>,
}

/// One namespace connection's business session.
pub struct DeviceSession {
    user_id: i64,
    user_name: String,
    auth_type: &'static str,
    client_ip: Option<String>,
    state: Mutex<DeviceSessionState>,
    online_closed: AtomicBool,
    online_gate: tokio::sync::Mutex<()>,
}

/// A read-only copy used so handlers never hold the session lock across I/O.
#[derive(Debug, Clone)]
pub struct SessionSnapshot {
    pub user_id: i64,
    pub user_name: String,
    pub auth_type: &'static str,
    pub client_ip: Option<String>,
    pub device: DeviceSessionState,
}

impl DeviceSession {
    /// Creates a connection session from the authenticated identity.
    #[must_use]
    pub fn new(identity: &Identity, client_ip: Option<String>) -> Self {
        Self {
            user_id: identity.user_id,
            user_name: identity.user_name.clone(),
            auth_type: identity.auth_type,
            client_ip,
            state: Mutex::new(DeviceSessionState {
                personal_key_id: identity.personal_key_id,
                ..Default::default()
            }),
            online_closed: AtomicBool::new(false),
            online_gate: tokio::sync::Mutex::new(()),
        }
    }

    /// Serialize online writes without retaining the synchronous state mutex.
    pub async fn online_write(&self) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        if self.online_closed.load(Ordering::Acquire) {
            return None;
        }
        let guard = self.online_gate.lock().await;
        if self.online_closed.load(Ordering::Acquire) {
            None
        } else {
            Some(guard)
        }
    }

    /// Fence queued writers immediately, then await the last admitted write.
    pub(super) fn close_online_writes(
        &self,
    ) -> impl std::future::Future<Output = tokio::sync::MutexGuard<'_, ()>> {
        self.online_closed.store(true, Ordering::Release);
        self.online_gate.lock()
    }

    /// Copies the session fields for one handler invocation.
    #[must_use]
    pub fn snapshot(&self) -> SessionSnapshot {
        let state = self.state.lock().expect("device session lock").clone();
        SessionSnapshot {
            user_id: self.user_id,
            user_name: self.user_name.clone(),
            auth_type: self.auth_type,
            client_ip: self.client_ip.clone(),
            device: state,
        }
    }

    /// Applies `_register_device_session`'s session mutation.
    ///
    /// Returns the route id and execution target the reply must join rooms for.
    pub fn apply_registration(&self, registration: RegistrationSession) -> (String, String) {
        let mut state = self.state.lock().expect("device session lock");
        let route_id = registration.route_id;
        let execution_target_id = registration.execution_target_id;
        state.reported_device_id = Some(registration.reported_device_id);
        state.device_id = Some(route_id.clone());
        state.logical_device_id = Some(registration.logical_device_id);
        state.device_name = Some(registration.device_name);
        state.runtime_transfer_host = registration.runtime_transfer_host;
        state.runtime_transfer_port = registration.runtime_transfer_port;
        state.runtime_instance_id = registration.runtime_instance_id;
        state.device_type = Some(registration.device_type);
        state.execution_target_id = Some(execution_target_id.clone());
        state.registered = true;
        state.last_presence_attempt = Some(std::time::Instant::now());
        (route_id, execution_target_id)
    }

    /// Applies the heartbeat's transfer-route write-back (`save_session`).
    pub fn apply_heartbeat_transfer(
        &self,
        runtime_transfer_host: Option<String>,
        runtime_transfer_port: Option<i64>,
    ) {
        let mut state = self.state.lock().expect("device session lock");
        state.runtime_transfer_host = runtime_transfer_host;
        state.runtime_transfer_port = runtime_transfer_port;
    }

    pub(super) fn reserve_presence_update(&self) -> bool {
        let mut state = self.state.lock().expect("device session lock");
        let now = std::time::Instant::now();
        if state
            .last_presence_attempt
            .is_some_and(|last| now.duration_since(last) < super::device_upsert::PERSIST_INTERVAL)
        {
            return false;
        }
        state.last_presence_attempt = Some(now);
        true
    }
}

/// One successful registration's session values.
pub struct RegistrationSession {
    pub reported_device_id: String,
    pub route_id: String,
    pub logical_device_id: String,
    pub device_name: String,
    pub runtime_transfer_host: Option<String>,
    pub runtime_transfer_port: Option<i64>,
    pub runtime_instance_id: Option<String>,
    pub device_type: DeviceType,
    pub execution_target_id: String,
}

#[derive(Default)]
struct ConnectionAttempts {
    by_peer: HashMap<String, Vec<Instant>>,
    newest_by_peer: BTreeSet<(Instant, String)>,
}

/// `_is_connection_rate_limited`: a sliding 30 s window per peer address.
#[derive(Default)]
pub struct ConnectionRateLimiter {
    attempts: Mutex<ConnectionAttempts>,
}

impl ConnectionRateLimiter {
    /// Records one attempt; returns `false` once the window is full.
    pub fn allow(&self, key: &str, now: Instant) -> bool {
        let mut attempts = self.attempts.lock().expect("rate limiter lock");
        if attempts.by_peer.len() >= MAX_RATE_LIMIT_KEYS {
            // A call can add one peer, so evict up to two expired peers to
            // shrink after bursts without scanning the peer collection.
            for _ in 0..2 {
                let Some((newest, _)) = attempts.newest_by_peer.first() else {
                    break;
                };
                if *newest + CONNECT_RATE_LIMIT_WINDOW > now {
                    break;
                }
                if let Some((_, oldest)) = attempts.newest_by_peer.pop_first() {
                    attempts.by_peer.remove(&oldest);
                }
            }
        }

        let window = attempts.by_peer.entry(key.to_owned()).or_default();
        let previous = window.iter().copied().max();
        window.retain(|at| *at + CONNECT_RATE_LIMIT_WINDOW > now);
        if window.len() >= CONNECT_RATE_LIMIT_MAX_ATTEMPTS {
            return false;
        }
        window.push(now);

        let newest = previous.map_or(now, |at| at.max(now));
        if previous != Some(newest) {
            if let Some(at) = previous {
                attempts.newest_by_peer.remove(&(at, key.to_owned()));
            }
            attempts.newest_by_peer.insert((newest, key.to_owned()));
        }
        true
    }
}

/// `DeviceRegistrationFingerprint`: the fields an exact reconnect must repeat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistrationFingerprint {
    pub display_name: String,
    pub client_ip: String,
    pub device_type: &'static str,
    pub bind_shell: &'static str,
    pub runtime_transfer_host: String,
    pub runtime_transfer_port: Option<i64>,
    pub runtime_instance_id: String,
    pub app_device_id: String,
}

/// `_get_recent_registration_display_name`/`_remember_registration`.
#[derive(Default)]
pub struct RegistrationDebounce {
    entries: Mutex<HashMap<(i64, String), DebounceEntry>>,
}

struct DebounceEntry {
    at: Instant,
    fingerprint: RegistrationFingerprint,
    display_name: String,
}

impl RegistrationDebounce {
    /// The cached display name for an exact recent registration.
    pub fn display_name(
        &self,
        user_id: i64,
        device_id: &str,
        fingerprint: &RegistrationFingerprint,
        now: Instant,
    ) -> Option<String> {
        let mut entries = self.entries.lock().expect("registration debounce lock");
        let key = (user_id, device_id.to_owned());
        let entry = entries.get(&key)?;
        if now.duration_since(entry.at) > REGISTER_DEBOUNCE {
            entries.remove(&key);
            return None;
        }
        (entry.fingerprint == *fingerprint).then(|| entry.display_name.clone())
    }

    /// Records a successful upsert.
    pub fn remember(
        &self,
        user_id: i64,
        device_id: &str,
        fingerprint: RegistrationFingerprint,
        display_name: String,
        now: Instant,
    ) {
        let mut entries = self.entries.lock().expect("registration debounce lock");
        if entries.len() > MAX_DEBOUNCE_ENTRIES {
            entries.retain(|_, entry| now.duration_since(entry.at) <= REGISTER_DEBOUNCE);
        }
        entries.insert(
            (user_id, device_id.to_owned()),
            DebounceEntry {
                at: now,
                fingerprint,
                display_name,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future as _;

    fn identity() -> Identity {
        Identity {
            user_id: 4443,
            user_name: "executor".into(),
            auth_type: "jwt",
            personal_key_id: None,
            email: None,
        }
    }

    #[tokio::test]
    async fn closure_waits_for_prior_write_and_rejects_late_writers() {
        let session = DeviceSession::new(&identity(), None);
        let write = session.online_write().await.unwrap();
        let close = session.close_online_writes();
        tokio::pin!(close);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(close.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        drop(write);
        drop(close.await);
        assert!(session.online_write().await.is_none());
        let replacement = DeviceSession::new(&identity(), None);
        assert!(replacement.online_write().await.is_some());
    }

    #[tokio::test]
    async fn a_writer_queued_before_disconnect_cannot_restore_online_state() {
        let session = DeviceSession::new(&identity(), None);
        let active = session.online_write().await.unwrap();
        let late = session.online_write();
        tokio::pin!(late);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(late.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        let close = session.close_online_writes();
        assert!(session.online_write().await.is_none());
        drop(active);
        assert!(late.await.is_none());
        drop(close.await);
    }

    #[test]
    fn registration_updates_the_session_fields() {
        let session = DeviceSession::new(&identity(), Some("127.0.0.1".into()));
        let (route, target) = session.apply_registration(RegistrationSession {
            reported_device_id: "d-1".into(),
            route_id: "app-record-7".into(),
            logical_device_id: "app-record-7".into(),
            device_name: "executor".into(),
            runtime_transfer_host: Some("192.0.2.1".into()),
            runtime_transfer_port: Some(17888),
            runtime_instance_id: Some("runtime-1".into()),
            device_type: DeviceType::App,
            execution_target_id: "app-record-7".into(),
        });
        assert_eq!(route, "app-record-7");
        assert_eq!(target, "app-record-7");
        let snapshot = session.snapshot();
        assert_eq!(snapshot.device.reported_device_id.as_deref(), Some("d-1"));
        assert_eq!(snapshot.device.device_id.as_deref(), Some("app-record-7"));
        assert_eq!(snapshot.client_ip.as_deref(), Some("127.0.0.1"));
        assert!(snapshot.device.registered);
    }

    #[test]
    fn rate_limiter_rejects_the_thirty_first_attempt_in_the_window() {
        let limiter = ConnectionRateLimiter::default();
        let now = Instant::now();
        for _ in 0..CONNECT_RATE_LIMIT_MAX_ATTEMPTS {
            assert!(limiter.allow("ip:127.0.0.1", now));
        }
        assert!(!limiter.allow("ip:127.0.0.1", now));
        assert!(limiter.allow("ip:127.0.0.1", now + CONNECT_RATE_LIMIT_WINDOW));
    }

    #[test]
    fn rate_limiter_reclaims_expired_peers_without_resetting_an_active_peer() {
        let limiter = ConnectionRateLimiter::default();
        let now = Instant::now();
        for index in 0..MAX_RATE_LIMIT_KEYS {
            assert!(limiter.allow(&format!("peer-{index}"), now));
        }
        for _ in 0..CONNECT_RATE_LIMIT_MAX_ATTEMPTS {
            assert!(limiter.allow("active", now + Duration::from_secs(1)));
        }

        let after_expiry = now + CONNECT_RATE_LIMIT_WINDOW;
        assert!(limiter.allow("new", after_expiry));
        assert_eq!(
            limiter.attempts.lock().unwrap().by_peer.len(),
            MAX_RATE_LIMIT_KEYS,
        );
        assert!(!limiter.allow("active", after_expiry));
        assert!(limiter.allow("peer-0", after_expiry));
    }

    #[test]
    fn debounce_requires_the_exact_fingerprint() {
        let debounce = RegistrationDebounce::default();
        let now = Instant::now();
        let fingerprint = RegistrationFingerprint {
            display_name: "executor".into(),
            client_ip: "127.0.0.1".into(),
            device_type: "local",
            bind_shell: "claudecode",
            runtime_transfer_host: String::new(),
            runtime_transfer_port: Some(17888),
            runtime_instance_id: String::new(),
            app_device_id: String::new(),
        };
        debounce.remember(1, "d-1", fingerprint.clone(), "executor".into(), now);
        assert_eq!(
            debounce.display_name(1, "d-1", &fingerprint, now),
            Some("executor".into())
        );
        let mut changed = fingerprint;
        changed.display_name = "other".into();
        assert_eq!(debounce.display_name(1, "d-1", &changed, now), None);
        assert_eq!(
            debounce.display_name(1, "d-1", &changed, now + REGISTER_DEBOUNCE),
            None
        );
    }
}
