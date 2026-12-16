// SPDX-License-Identifier: Apache-2.0
//! Owner-scoped login reservations shared by the reconciliation lanes.

use super::{retry_delay, DISCOVERY_BATCH_SIZE};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::{
    sync::{futures::Notified, watch, Mutex as AsyncMutex, MutexGuard, Notify, TryLockError},
    time::Instant,
};

pub(super) type Target = (u64, String);
type LocalTarget = (PathBuf, String);
const LOCAL_TARGET_LIMIT: usize = 256;

pub(in crate::plugin_account_auth) struct PendingLogins {
    state: Mutex<PendingLoginState>,
    ready: Notify,
    owner: watch::Sender<u64>,
    pub(in crate::plugin_account_auth) retry_local: watch::Sender<()>,
}

impl Default for PendingLogins {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            ready: Notify::new(),
            owner: watch::channel(0).0,
            retry_local: watch::channel(()).0,
        }
    }
}

/// Removing the last live gate is O(1), including installation churn.
pub(in crate::plugin_account_auth) struct ActionGate {
    owner: Weak<PendingLogins>,
    id: u64,
    inner: Arc<ActionState>,
}

struct ActionState {
    mutex: AsyncMutex<()>,
    released: Notify,
    foreground: watch::Sender<usize>,
}

impl Default for ActionState {
    fn default() -> Self {
        Self {
            mutex: AsyncMutex::new(()),
            released: Notify::new(),
            foreground: watch::channel(0).0,
        }
    }
}

pub(in crate::plugin_account_auth) struct ActionGuard<'a> {
    guard: Option<MutexGuard<'a, ()>>,
    released: &'a Notify,
    foreground: Option<ForegroundDemand<'a>>,
}

struct ForegroundDemand<'a> {
    state: &'a ActionState,
}

impl Drop for ForegroundDemand<'_> {
    fn drop(&mut self) {
        self.state.foreground.send_modify(|count| *count -= 1);
        self.state.released.notify_waiters();
    }
}

impl Drop for ActionGuard<'_> {
    fn drop(&mut self) {
        drop(self.guard.take());
        drop(self.foreground.take());
        self.released.notify_waiters();
    }
}

impl ActionGate {
    pub(in crate::plugin_account_auth) async fn lock(&self) -> ActionGuard<'_> {
        self.inner.foreground.send_modify(|count| *count += 1);
        let demand = ForegroundDemand { state: &self.inner };
        // Drop the queued lock future before notifying on cancellation: it may
        // already own a handoff permit without having returned an ActionGuard.
        let waiting = self.inner.mutex.lock();
        tokio::pin!(waiting);
        let guard = waiting.await;
        ActionGuard {
            guard: Some(guard),
            released: &self.inner.released,
            foreground: Some(demand),
        }
    }

    pub(in crate::plugin_account_auth) fn try_lock(&self) -> Result<ActionGuard<'_>, TryLockError> {
        Ok(ActionGuard {
            guard: Some(self.inner.mutex.try_lock()?),
            released: &self.inner.released,
            foreground: None,
        })
    }

    pub(in crate::plugin_account_auth) fn released(&self) -> Notified<'_> {
        self.inner.released.notified()
    }

    pub(in crate::plugin_account_auth) async fn foreground_requested(&self) {
        let mut foreground = self.inner.foreground.subscribe();
        while *foreground.borrow_and_update() == 0 {
            if foreground.changed().await.is_err() {
                return;
            }
        }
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
    local: HashMap<LocalTarget, watch::Sender<()>>,
    probes: HashMap<LocalTarget, watch::Sender<()>>,
    unbound: BTreeMap<Target, Instant>,
    processing: HashSet<Target>,
    // A cancelled batch still owns its slot until finish/drop releases it.
    cancelled: HashSet<Target>,
    actions: HashMap<u64, Weak<ActionState>>,
    registered: BTreeMap<Target, Instant>,
    registered_expiry: BTreeSet<(Instant, Target)>,
    ready_installations: BTreeSet<(Instant, u64)>,
    ready_targets: HashMap<u64, BTreeSet<(Instant, String)>>,
    occupied: HashMap<u64, usize>,
    // The owner revision scopes this index; waiters remove their last weak entry.
    completed: HashMap<Target, Weak<Notify>>,
}

pub(in crate::plugin_account_auth) struct LocalProbe {
    owner: Arc<PendingLogins>,
    pub(in crate::plugin_account_auth) key: LocalTarget,
    ticket: watch::Receiver<()>,
}

impl Drop for LocalProbe {
    fn drop(&mut self) {
        let mut state = self.owner.state.lock().expect("pending plugin logins");
        if self.ticket.has_changed().is_ok() {
            state.probes.remove(&self.key);
        }
    }
}

struct RegistrationWait<'a> {
    logins: &'a PendingLogins,
    revision: u64,
    key: Target,
    completed: Arc<Notify>,
}

impl Drop for RegistrationWait<'_> {
    fn drop(&mut self) {
        let mut state = self.logins.state.lock().expect("pending plugin logins");
        if state.revision == self.revision
            && Arc::strong_count(&self.completed) == 1
            && state
                .completed
                .get(&self.key)
                .is_some_and(|signal| Weak::ptr_eq(signal, &Arc::downgrade(&self.completed)))
        {
            state.completed.remove(&self.key);
        }
    }
}

struct PendingLogin {
    ready_at: Instant,
    failures: u32,
    reserved: bool,
}

impl PendingLoginState {
    fn registering(&self, key: &Target) -> bool {
        self.entries.contains_key(key)
            || (self.processing.contains(key) && !self.cancelled.contains(key))
    }

    fn occupies_installation(&self, key: &Target) -> bool {
        self.processing.contains(key) || self.entries.get(key).is_some_and(|entry| entry.reserved)
    }

    fn update_occupied(&mut self, key: &Target, previously: bool) {
        match (previously, self.occupies_installation(key)) {
            (false, true) => *self.occupied.entry(key.0).or_default() += 1,
            (true, false) => {
                let count = self
                    .occupied
                    .get_mut(&key.0)
                    .expect("occupied installation");
                *count -= 1;
                if *count == 0 {
                    self.occupied.remove(&key.0);
                }
            }
            _ => {}
        }
    }

    fn schedule(&mut self, key: &Target, ready_at: Instant, insert: bool) {
        let targets = self.ready_targets.entry(key.0).or_default();
        if let Some((due, _)) = targets.first() {
            self.ready_installations.remove(&(*due, key.0));
        }
        if insert {
            targets.insert((ready_at, key.1.clone()));
        } else {
            targets.remove(&(ready_at, key.1.clone()));
        }
        if let Some((due, _)) = targets.first() {
            self.ready_installations.insert((*due, key.0));
        } else {
            self.ready_targets.remove(&key.0);
        }
    }

    fn set_entry(&mut self, key: Target, entry: PendingLogin) {
        let occupied = self.occupies_installation(&key);
        let ready_at = entry.ready_at;
        let previous = self.entries.insert(key.clone(), entry);
        if !self.processing.contains(&key) {
            if let Some(previous) = previous {
                self.schedule(&key, previous.ready_at, false);
            }
            self.schedule(&key, ready_at, true);
        }
        self.update_occupied(&key, occupied);
    }

    fn remove_entry(&mut self, key: &Target) -> Option<PendingLogin> {
        let occupied = self.occupies_installation(key);
        let entry = self.entries.remove(key)?;
        if !self.processing.contains(key) {
            self.schedule(key, entry.ready_at, false);
        }
        self.update_occupied(key, occupied);
        Some(entry)
    }

    fn set_processing(&mut self, key: &Target, processing: bool) {
        let occupied = self.occupies_installation(key);
        let changed = if processing {
            self.processing.insert(key.clone())
        } else {
            self.cancelled.remove(key);
            self.processing.remove(key)
        };
        if changed {
            if let Some(ready_at) = self.entries.get(key).map(|entry| entry.ready_at) {
                self.schedule(key, ready_at, !processing);
            }
            self.update_occupied(key, occupied);
        }
    }

    fn remove_registered(&mut self, key: &Target) {
        if let Some(expiry) = self.registered.remove(key) {
            self.registered_expiry.remove(&(expiry, key.clone()));
        }
    }

    fn register(&mut self, key: &Target, now: Instant) {
        // Expire a bounded number per result, never scan receipts under the shared lock.
        for _ in 0..DISCOVERY_BATCH_SIZE {
            let Some((expiry, expired)) = self.registered_expiry.first() else {
                break;
            };
            if *expiry > now {
                break;
            }
            let expired = expired.clone();
            self.remove_registered(&expired);
        }
        self.remove_registered(key);
        let expiry = now + Duration::from_secs(60);
        self.registered.insert(key.clone(), expiry);
        self.registered_expiry.insert((expiry, key.clone()));
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.local.clear();
        self.probes.clear();
        self.unbound.clear();
        self.processing.clear();
        self.cancelled.clear();
        self.actions.clear();
        self.registered.clear();
        self.registered_expiry.clear();
        self.ready_installations.clear();
        self.ready_targets.clear();
        self.occupied.clear();
        self.completed.clear();
    }

    fn notify_completed(&self, key: &Target) {
        if let Some(completed) = self.completed.get(key).and_then(Weak::upgrade) {
            completed.notify_waiters();
        }
    }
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
        if !state.entries.contains_key(key) && !state.cancelled.contains(key) {
            let now = Instant::now();
            match outcome {
                LoginOutcome::Finished => {}
                LoginOutcome::Registered => {
                    state.register(key, now);
                }
                LoginOutcome::RetryDiscovery | LoginOutcome::RetryRegistration => {
                    let failures = failures.saturating_add(1);
                    state.set_entry(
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
        state.set_processing(key, false);
        self.logins.ready.notify_one();
        state.notify_completed(key);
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
                state.set_processing(key, false);
                state.notify_completed(key);
            }
        }
    }
}

impl PendingLogins {
    // Never reuse a targeted or inconclusive lookup as proof of an empty account set.
    pub(in crate::plugin_account_auth) fn observe_status(
        &self,
        revision: u64,
        id: u64,
        slug: &str,
        response: &serde_json::Value,
    ) {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision {
            return;
        }
        let key = (id, slug.to_owned());
        state.unbound.remove(&key);
        if response
            .get("status")
            .is_some_and(serde_json::Value::is_null)
            || response["managedState"] == "disabled" && response["probeOutcome"] == "confirmed"
        {
            // Eviction simply requires a fresh status probe. Never scan on a detail refresh.
            if state.unbound.len() == LOCAL_TARGET_LIMIT {
                state.unbound.pop_first();
            }
            state
                .unbound
                .insert(key, Instant::now() + Duration::from_secs(15));
        }
    }

    pub(in crate::plugin_account_auth) fn take_unbound(&self, id: u64, slug: &str) -> bool {
        self.state
            .lock()
            .expect("pending plugin logins")
            .unbound
            .remove(&(id, slug.to_owned()))
            .is_some_and(|until| until > Instant::now())
    }

    // Reuse must not displace an interactive login or a verified delivery.
    pub(in crate::plugin_account_auth) fn probe_local(
        self: &Arc<Self>,
        revision: u64,
        key: LocalTarget,
        reuse: bool,
    ) -> Option<LocalProbe> {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision
            || (reuse && (state.local.contains_key(&key) || state.probes.contains_key(&key)))
            || (state.probes.len() >= LOCAL_TARGET_LIMIT && !state.probes.contains_key(&key))
        {
            return None;
        }
        let (cancel, ticket) = watch::channel(());
        state.probes.insert(key.clone(), cancel);
        Some(LocalProbe {
            owner: self.clone(),
            key,
            ticket,
        })
    }

    pub(in crate::plugin_account_auth) fn begin_local(
        &self,
        revision: u64,
        probe: &LocalProbe,
    ) -> Option<watch::Receiver<()>> {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision
            || probe.ticket.has_changed().is_err()
            || (state.local.len() >= LOCAL_TARGET_LIMIT && !state.local.contains_key(&probe.key))
        {
            return None;
        }
        let (cancel, ticket) = watch::channel(());
        state.probes.remove(&probe.key);
        state.local.insert(probe.key.clone(), cancel);
        Some(ticket)
    }

    pub(in crate::plugin_account_auth) fn finish_local(
        &self,
        key: &LocalTarget,
        ticket: Option<&watch::Receiver<()>>,
    ) {
        let mut state = self.state.lock().expect("pending plugin logins");
        if ticket.is_none() {
            state.probes.remove(key);
        }
        if ticket.is_none_or(|ticket| ticket.has_changed().is_ok()) {
            state.local.remove(key);
        }
    }

    pub(in crate::plugin_account_auth) fn local_pending(&self, key: &LocalTarget) -> bool {
        self.state
            .lock()
            .expect("pending plugin logins")
            .local
            .contains_key(key)
    }

    pub(in crate::plugin_account_auth) fn registering(&self, id: u64, slug: &str) -> bool {
        let state = self.state.lock().expect("pending plugin logins");
        state.registering(&(id, slug.to_owned()))
    }

    pub(in crate::plugin_account_auth) fn disconnect(&self, revision: u64, key: Target) {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision {
            return;
        }
        state.remove_entry(&key);
        state.remove_registered(&key);
        state.unbound.remove(&key);
        state.notify_completed(&key);
        if state.processing.contains(&key) {
            state.cancelled.insert(key);
        }
    }

    pub(super) fn registration_cancelled(&self, key: &Target) -> bool {
        let state = self.state.lock().expect("pending plugin logins");
        state.cancelled.contains(key)
    }

    pub(in crate::plugin_account_auth) fn submit(&self, installed_id: u64, connector_slug: String) {
        let mut state = self.state.lock().expect("pending plugin logins");
        let key = (installed_id, connector_slug);
        state.unbound.remove(&key);
        state.remove_registered(&key);
        state.set_entry(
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
        state.ready_installations.first().map(|(due, _)| *due)
    }

    pub(in crate::plugin_account_auth) fn clear_owner(&self) {
        let mut state = self.state.lock().expect("pending plugin logins");
        state.revision += 1;
        self.owner.send_replace(state.revision);
        state.clear();
    }

    fn registration_wait(
        &self,
        revision: u64,
        key: &Target,
    ) -> Result<RegistrationWait<'_>, super::super::AuthError> {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision {
            return Err(super::super::AuthError("plugin_auth_execution_cancelled"));
        }
        let completed = match state.completed.get(key).and_then(Weak::upgrade) {
            Some(completed) => completed,
            None => {
                let completed = Arc::new(Notify::new());
                state
                    .completed
                    .insert(key.clone(), Arc::downgrade(&completed));
                completed
            }
        };
        Ok(RegistrationWait {
            logins: self,
            revision,
            key: key.clone(),
            completed,
        })
    }

    pub(in crate::plugin_account_auth) async fn wait_registered(
        &self,
        revision: u64,
        key: &Target,
        deadline: Instant,
    ) -> Result<(), super::super::AuthError> {
        let mut owner = self.subscribe_owner();
        let waiting = self.registration_wait(revision, key)?;
        loop {
            let changed = waiting.completed.notified();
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
                if !state.registering(key) {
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
            tokio::time::timeout_at(deadline, async {
                tokio::select! {
                    _ = owner.changed() => {},
                    _ = changed => {},
                }
            })
            .await
            .map_err(|_| super::super::AuthError("plugin_auth_timeout"))?;
        }
    }

    pub(super) fn invalidate_registrations(&self, revision: u64, id: Option<u64>) {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision == revision {
            if let Some(id) = id {
                while let Some(key) = state
                    .registered
                    .range((id, String::new())..)
                    .next()
                    .filter(|(key, _)| key.0 == id)
                    .map(|(key, _)| key.clone())
                {
                    state.remove_registered(&key);
                }
            } else {
                state.registered.clear();
                state.registered_expiry.clear();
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
        let now = Instant::now();
        for _ in 0..DISCOVERY_BATCH_SIZE {
            let Some((due, id)) = state.ready_installations.first().copied() else {
                break;
            };
            if due > now {
                break;
            }
            if let Some((due, slug)) = state
                .ready_targets
                .get(&id)
                .and_then(|targets| targets.first())
                .filter(|(due, _)| *due <= now)
                .cloned()
            {
                let key = (id, slug);
                let entry = state.remove_entry(&key).expect("indexed pending login");
                debug_assert_eq!(entry.ready_at, due);
                state.set_processing(&key, true);
                entries.insert(key, entry.failures);
            }
        }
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
            return !state.occupied.is_empty();
        }
        state.occupied.contains_key(&installed_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        future::Future,
        sync::atomic::{AtomicUsize, Ordering},
        task::{Context, Poll, Wake, Waker},
    };

    #[test]
    fn disconnect_invalidates_an_inflight_reuse_only_for_its_connector() {
        let logins = Arc::new(PendingLogins::default());
        let key = (PathBuf::from("plugin"), "mail".into());
        let other = (key.0.clone(), "calendar".into());
        let stale = logins.probe_local(0, key.clone(), true).unwrap();
        let current = logins.probe_local(0, other, true).unwrap();
        assert!(!logins.local_pending(&key));
        logins.finish_local(&key, None);
        let fresh = logins.probe_local(0, key.clone(), true).unwrap();
        assert!(logins.begin_local(0, &stale).is_none());
        drop(stale);
        assert!(logins.begin_local(0, &current).is_some());
        let active = logins.begin_local(0, &fresh).unwrap();
        assert!(logins.probe_local(0, key.clone(), true).is_none());
        assert!(active.has_changed().is_ok());
        logins.finish_local(&key, None);
        assert!(active.has_changed().is_err());
    }

    #[test]
    fn only_verified_interactive_login_can_replace_an_active_delivery() {
        let logins = Arc::new(PendingLogins::default());
        let key = (PathBuf::from("plugin"), "mail".into());
        let first = logins.probe_local(0, key.clone(), false).unwrap();
        assert!(logins.probe_local(0, key.clone(), true).is_none());
        let active = logins.begin_local(0, &first).unwrap();
        drop(logins.probe_local(0, key.clone(), false).unwrap());
        let next = logins.probe_local(0, key.clone(), false).unwrap();
        assert!(active.has_changed().is_ok());
        let replacement = logins.begin_local(0, &next).unwrap();
        assert!(active.has_changed().is_err());
        logins.finish_local(&key, Some(&active));
        assert!(replacement.has_changed().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn empty_status_is_single_use_and_scoped_to_owner_installation_and_connector() {
        let logins = PendingLogins::default();
        let empty = serde_json::json!({"status":null});
        for slug in ["mail", "calendar"] {
            logins.observe_status(0, 42, slug, &empty);
        }
        assert!(!logins.take_unbound(43, "mail"));
        assert!(logins.take_unbound(42, "mail"));
        assert!(!logins.take_unbound(42, "mail"));
        assert!(logins.take_unbound(42, "calendar"));
        logins.observe_status(0, 42, "mail", &empty);
        tokio::time::advance(Duration::from_secs(16)).await;
        assert!(!logins.take_unbound(42, "mail"));
        logins.observe_status(0, 42, "mail", &empty);
        logins.clear_owner();
        logins.observe_status(0, 42, "mail", &empty);
        assert!(!logins.take_unbound(42, "mail"));
    }

    #[derive(Default)]
    struct CountWake(AtomicUsize);

    impl Wake for CountWake {
        fn wake(self: Arc<Self>) {
            self.wake_by_ref();
        }

        fn wake_by_ref(self: &Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn completing_one_target_wakes_only_its_waiter_at_two_and_sixty_four_targets() {
        for count in [2, 64] {
            let logins = Arc::new(PendingLogins::default());
            let targets: Vec<_> = (1..=count)
                .map(|connector| (42, format!("mail-{connector:03}")))
                .collect();
            for target in &targets {
                logins.submit(target.0, target.1.clone());
            }
            let mut batches = Vec::new();
            while logins.next_ready().is_some() {
                batches.push(logins.take());
            }
            let deadline = Instant::now() + Duration::from_secs(90);
            let mut waits: Vec<_> = targets
                .iter()
                .map(|target| {
                    Box::pin(tokio::task::unconstrained(
                        logins.wait_registered(0, target, deadline),
                    ))
                })
                .collect();
            let counters: Vec<_> = (0..count).map(|_| Arc::new(CountWake::default())).collect();
            for (waiting, counter) in waits.iter_mut().zip(&counters) {
                let waker = Waker::from(counter.clone());
                assert!(waiting
                    .as_mut()
                    .poll(&mut Context::from_waker(&waker))
                    .is_pending());
            }
            for (index, target) in targets.iter().enumerate() {
                batches
                    .iter_mut()
                    .find(|batch| batch.contains(target))
                    .unwrap()
                    .finish(target, LoginOutcome::Registered);
                assert_eq!(counters[index].0.load(Ordering::SeqCst), 1);
                assert_eq!(
                    counters
                        .iter()
                        .map(|counter| counter.0.load(Ordering::SeqCst))
                        .sum::<usize>(),
                    index + 1,
                    "a completion must not wake unrelated targets"
                );
                let waker = Waker::from(counters[index].clone());
                assert_eq!(
                    waits[index].as_mut().poll(&mut Context::from_waker(&waker)),
                    Poll::Ready(Ok(()))
                );
            }
            drop(waits);
            assert!(logins.state.lock().unwrap().completed.is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn target_waits_cancel_with_owner_and_prune_notifications_after_timeout_or_drop() {
        let logins = Arc::new(PendingLogins::default());
        let target = (42, "mail".to_owned());
        logins.submit(target.0, target.1.clone());
        let deadline = Instant::now() + Duration::from_secs(90);
        let mut waiting = Box::pin(logins.wait_registered(0, &target, deadline));
        assert!(futures_util::poll!(&mut waiting).is_pending());
        assert_eq!(logins.state.lock().unwrap().completed.len(), 1);
        drop(waiting);
        assert!(logins.state.lock().unwrap().completed.is_empty());

        let mut batch = logins.take();
        let mut retry = Box::pin(logins.wait_registered(0, &target, deadline));
        assert!(futures_util::poll!(&mut retry).is_pending());
        batch.finish(&target, LoginOutcome::RetryRegistration);
        assert_eq!(
            retry.await,
            Err(super::super::super::AuthError(
                "plugin_auth_source_unavailable"
            ))
        );
        assert!(logins.next_ready().is_some());
        assert!(logins.state.lock().unwrap().completed.is_empty());

        logins.submit(target.0, target.1.clone());
        let mut old = Box::pin(logins.wait_registered(0, &target, deadline));
        assert!(futures_util::poll!(&mut old).is_pending());
        logins.clear_owner();
        logins.submit(target.0, target.1.clone());
        let mut current = Box::pin(logins.wait_registered(1, &target, deadline));
        assert!(futures_util::poll!(&mut current).is_pending());
        assert_eq!(
            old.await,
            Err(super::super::super::AuthError(
                "plugin_auth_execution_cancelled"
            ))
        );
        assert_eq!(logins.state.lock().unwrap().completed.len(), 1);
        tokio::time::advance(Duration::from_secs(90)).await;
        assert_eq!(
            current.await,
            Err(super::super::super::AuthError("plugin_auth_timeout"))
        );
        assert!(logins.state.lock().unwrap().completed.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn connector_budget_preserves_due_targets_across_installations_and_remaining_batches() {
        let logins = Arc::new(PendingLogins::default());
        for connector in 0..DISCOVERY_BATCH_SIZE + 3 {
            logins.submit(42, format!("mail-{connector:03}"));
        }
        logins.submit(43, "other".to_owned());
        let due = logins.next_ready().unwrap();
        let mut first = logins.take();
        assert_eq!(first.targets().count(), DISCOVERY_BATCH_SIZE);
        assert_eq!(logins.next_ready(), Some(due));
        let mut remaining = logins.take();
        assert_eq!(remaining.targets().count(), 4);
        assert!(remaining.contains(&(43, "other".to_owned())));
        assert!(logins.next_ready().is_none());
        assert!(logins.contains_installation(42));
        assert!(logins.contains_installation(43));

        let retry = first.targets().next().unwrap().clone();
        first.finish(&retry, LoginOutcome::RetryRegistration);
        first.finish_remaining(LoginOutcome::Registered);
        remaining.finish_remaining(LoginOutcome::Registered);
        assert!(!logins.contains_installation(0));
        assert_eq!(
            logins.state.lock().unwrap().registered.len(),
            DISCOVERY_BATCH_SIZE + 3
        );
        tokio::time::advance(Duration::from_secs(30)).await;
        let mut retried = logins.take();
        assert_eq!(retried.targets().collect::<Vec<_>>(), vec![&retry]);
        retried.finish(&retry, LoginOutcome::Registered);
        let state = logins.state.lock().unwrap();
        assert!(state.ready_installations.is_empty());
        assert!(state.ready_targets.is_empty());
        assert!(state.occupied.is_empty());
        assert_eq!(state.registered.len(), DISCOVERY_BATCH_SIZE + 4);
        assert_eq!(state.registered.len(), state.registered_expiry.len());
    }

    #[test]
    fn receipt_renewal_and_expiry_do_not_accumulate_stale_deadlines() {
        let mut state = PendingLoginState::default();
        let started = Instant::now();
        for second in 0..256 {
            let key = (second % 32 + 1, "mail".to_owned());
            state.register(&key, started + Duration::from_secs(second));
            assert!(state.registered.len() <= 32);
            assert_eq!(state.registered.len(), state.registered_expiry.len());
        }
        let expired = started + Duration::from_secs(400);
        for id in 1..=32 {
            state.register(&(id, "mail".to_owned()), expired);
        }
        assert_eq!(state.registered.len(), 32);
        assert!(state
            .registered
            .values()
            .all(|deadline| *deadline > expired));
        for id in 1..=32 {
            state.remove_registered(&(id, "mail".to_owned()));
        }
        assert!(state.registered.is_empty());
        assert!(state.registered_expiry.is_empty());
    }
}
