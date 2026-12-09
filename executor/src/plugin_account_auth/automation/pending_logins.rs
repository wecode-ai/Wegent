// SPDX-License-Identifier: Apache-2.0
//! Owner-scoped login reservations shared by the reconciliation lanes.

use super::{retry_delay, DISCOVERY_BATCH_SIZE};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::{
    sync::{futures::Notified, watch, Mutex as AsyncMutex, MutexGuard, Notify, TryLockError},
    time::Instant,
};

pub(super) type Target = (u64, String);

pub(in crate::plugin_account_auth) struct PendingLogins {
    state: Mutex<PendingLoginState>,
    ready: Notify,
    completed: Notify,
    owner: watch::Sender<u64>,
}

impl Default for PendingLogins {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            ready: Notify::new(),
            completed: Notify::new(),
            owner: watch::channel(0).0,
        }
    }
}

/// Removing the last live gate is O(1), including installation churn.
pub(in crate::plugin_account_auth) struct ActionGate {
    owner: Weak<PendingLogins>,
    id: u64,
    inner: Arc<ActionState>,
}

#[derive(Default)]
struct ActionState {
    mutex: AsyncMutex<()>,
    released: Notify,
}

pub(in crate::plugin_account_auth) struct ActionGuard<'a> {
    guard: Option<MutexGuard<'a, ()>>,
    released: &'a Notify,
}

struct LockCancellation<'a> {
    released: Option<&'a Notify>,
}

impl Drop for LockCancellation<'_> {
    fn drop(&mut self) {
        if let Some(released) = self.released {
            released.notify_waiters();
        }
    }
}

impl Drop for ActionGuard<'_> {
    fn drop(&mut self) {
        drop(self.guard.take());
        self.released.notify_waiters();
    }
}

impl ActionGate {
    pub(in crate::plugin_account_auth) async fn lock(&self) -> ActionGuard<'_> {
        let mut cancellation = LockCancellation {
            released: Some(&self.inner.released),
        };
        // Drop the queued lock future before notifying on cancellation: it may
        // already own a handoff permit without having returned an ActionGuard.
        let waiting = self.inner.mutex.lock();
        tokio::pin!(waiting);
        let guard = waiting.await;
        cancellation.released = None;
        ActionGuard {
            guard: Some(guard),
            released: &self.inner.released,
        }
    }

    pub(in crate::plugin_account_auth) fn try_lock(&self) -> Result<ActionGuard<'_>, TryLockError> {
        Ok(ActionGuard {
            guard: Some(self.inner.mutex.try_lock()?),
            released: &self.inner.released,
        })
    }

    pub(in crate::plugin_account_auth) fn released(&self) -> Notified<'_> {
        self.inner.released.notified()
    }
}

impl Drop for ActionGate {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.upgrade() {
            let mut state = owner.state.lock().expect("pending plugin logins");
            if Arc::strong_count(&self.inner) == 1
                && state
                    .actions
                    .get(&self.id)
                    .is_some_and(|gate| Weak::ptr_eq(gate, &Arc::downgrade(&self.inner)))
            {
                state.actions.remove(&self.id);
            }
        }
    }
}

#[derive(Default)]
struct PendingLoginState {
    revision: u64,
    entries: HashMap<Target, PendingLogin>,
    processing: HashSet<Target>,
    actions: HashMap<u64, Weak<ActionState>>,
    registered: BTreeMap<Target, Instant>,
}

struct PendingLogin {
    ready_at: Instant,
    failures: u32,
    reserved: bool,
}

pub(in crate::plugin_account_auth) struct PendingLoginBatch {
    logins: Arc<PendingLogins>,
    pub(super) revision: u64,
    entries: HashMap<Target, u32>,
}

#[derive(Clone, Copy)]
pub(super) enum LoginOutcome {
    Finished,
    Registered,
    RetryDiscovery,
    RetryRegistration,
}

impl PendingLoginBatch {
    pub(super) fn targets(&self) -> impl Iterator<Item = &Target> {
        self.entries.keys()
    }

    pub(super) fn contains(&self, key: &Target) -> bool {
        self.entries.contains_key(key)
    }

    pub(super) fn finish(&mut self, key: &Target, outcome: LoginOutcome) {
        let Some(failures) = self.entries.remove(key) else {
            return;
        };
        let mut state = self.logins.state.lock().expect("pending plugin logins");
        if state.revision != self.revision {
            return;
        }
        // A newer login already queued for this target takes precedence.
        if !state.entries.contains_key(key) {
            let now = Instant::now();
            match outcome {
                LoginOutcome::Finished => {}
                LoginOutcome::Registered => {
                    state.registered.retain(|_, deadline| *deadline > now);
                    state
                        .registered
                        .insert(key.clone(), now + Duration::from_secs(60));
                }
                LoginOutcome::RetryDiscovery | LoginOutcome::RetryRegistration => {
                    let failures = failures.saturating_add(1);
                    state.entries.insert(
                        key.clone(),
                        PendingLogin {
                            ready_at: now + retry_delay(failures),
                            failures,
                            reserved: matches!(outcome, LoginOutcome::RetryDiscovery),
                        },
                    );
                }
            }
        }
        state.processing.remove(key);
        self.logins.ready.notify_one();
        self.logins.completed.notify_waiters();
    }

    pub(super) fn finish_remaining(&mut self, outcome: LoginOutcome) {
        let remaining: Vec<_> = self.entries.keys().cloned().collect();
        for key in remaining {
            self.finish(&key, outcome);
        }
    }
}

impl Drop for PendingLoginBatch {
    fn drop(&mut self) {
        let mut state = self.logins.state.lock().expect("pending plugin logins");
        if state.revision == self.revision {
            for key in self.entries.keys() {
                state.processing.remove(key);
            }
        }
        drop(state);
        self.logins.completed.notify_waiters();
    }
}

impl PendingLogins {
    pub(in crate::plugin_account_auth) fn submit(&self, installed_id: u64, connector_slug: String) {
        let mut state = self.state.lock().expect("pending plugin logins");
        let key = (installed_id, connector_slug);
        state.registered.remove(&key);
        state.entries.insert(
            key,
            PendingLogin {
                ready_at: Instant::now(),
                failures: 0,
                reserved: true,
            },
        );
        self.ready.notify_one();
    }

    pub(in crate::plugin_account_auth) async fn notified(&self) {
        self.ready.notified().await;
    }

    pub(in crate::plugin_account_auth) fn wake(&self) {
        self.ready.notify_one();
    }

    pub(in crate::plugin_account_auth) fn next_ready(&self) -> Option<Instant> {
        let state = self.state.lock().expect("pending plugin logins");
        state
            .entries
            .iter()
            .filter(|(key, _)| !state.processing.contains(*key))
            .map(|(_, entry)| entry.ready_at)
            .min()
    }

    pub(in crate::plugin_account_auth) fn clear_owner(&self) {
        let mut state = self.state.lock().expect("pending plugin logins");
        state.revision += 1;
        self.owner.send_replace(state.revision);
        state.entries.clear();
        state.processing.clear();
        state.actions.clear();
        state.registered.clear();
        self.completed.notify_waiters();
    }

    pub(in crate::plugin_account_auth) async fn wait_registered(
        &self,
        revision: u64,
        key: &Target,
        deadline: Instant,
    ) -> Result<(), super::super::AuthError> {
        loop {
            let changed = self.completed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let state = self.state.lock().expect("pending plugin logins");
                if state.revision != revision {
                    return Err(super::super::AuthError("plugin_auth_execution_cancelled"));
                }
                if state
                    .registered
                    .get(key)
                    .is_some_and(|until| *until > Instant::now())
                {
                    return Ok(());
                }
                if !state.entries.contains_key(key) && !state.processing.contains(key) {
                    return Err(super::super::AuthError("plugin_auth_reconnect_required"));
                }
                if !state.processing.contains(key)
                    && state
                        .entries
                        .get(key)
                        .is_some_and(|entry| entry.failures > 0)
                {
                    return Err(super::super::AuthError("plugin_auth_source_unavailable"));
                }
            }
            tokio::time::timeout_at(deadline, changed)
                .await
                .map_err(|_| super::super::AuthError("plugin_auth_timeout"))?;
        }
    }

    pub(super) fn invalidate_registrations(&self, revision: u64, id: Option<u64>) {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision == revision {
            if let Some(id) = id {
                super::super::inventory::remove_installation(&mut state.registered, id);
            } else {
                state.registered.clear();
            }
        }
    }

    pub(super) fn recently_registered(&self, revision: u64, key: &Target) -> bool {
        let state = self.state.lock().expect("pending plugin logins");
        state.revision == revision
            && state
                .registered
                .get(key)
                .is_some_and(|until| *until > Instant::now())
    }

    pub(in crate::plugin_account_auth) fn revision(&self) -> u64 {
        self.state.lock().expect("pending plugin logins").revision
    }

    pub(in crate::plugin_account_auth) fn take(self: &Arc<Self>) -> PendingLoginBatch {
        let mut state = self.state.lock().expect("pending plugin logins");
        let mut entries = HashMap::new();
        let mut installations = HashSet::new();
        let now = Instant::now();
        let PendingLoginState {
            entries: queued,
            processing,
            ..
        } = &mut *state;
        queued.retain(|key, entry| {
            if entry.ready_at > now
                || processing.contains(key)
                || (installations.len() == DISCOVERY_BATCH_SIZE && !installations.contains(&key.0))
            {
                return true;
            }
            installations.insert(key.0);
            entries.insert(key.clone(), entry.failures);
            false
        });
        processing.extend(entries.keys().cloned());
        PendingLoginBatch {
            logins: self.clone(),
            revision: state.revision,
            entries,
        }
    }

    pub(in crate::plugin_account_auth) fn subscribe_owner(&self) -> watch::Receiver<u64> {
        self.owner.subscribe()
    }

    pub(in crate::plugin_account_auth) fn action_gate(
        self: &Arc<Self>,
        revision: u64,
        id: u64,
    ) -> Option<ActionGate> {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision {
            return None;
        }
        let inner = match state.actions.get(&id).and_then(Weak::upgrade) {
            Some(gate) => gate,
            None => {
                let gate = Arc::new(ActionState::default());
                state.actions.insert(id, Arc::downgrade(&gate));
                gate
            }
        };
        Some(ActionGate {
            owner: Arc::downgrade(self),
            id,
            inner,
        })
    }

    pub(in crate::plugin_account_auth) fn contains_installation(&self, installed_id: u64) -> bool {
        let state = self.state.lock().expect("pending plugin logins");
        // Old revocation records may lack resolvable installation metadata.
        if installed_id == 0 {
            return !state.processing.is_empty()
                || state.entries.values().any(|entry| entry.reserved);
        }
        state.processing.iter().any(|(id, _)| *id == installed_id)
            || state
                .entries
                .iter()
                .any(|((id, _), entry)| *id == installed_id && entry.reserved)
    }
}
