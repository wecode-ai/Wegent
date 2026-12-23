//! Local action and replay reservations, fenced by the current account revision.
use super::*;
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
            self.owner.sync_ready.notify_one();
        }
    }
}

impl PendingLogins {
    // Reuse must not displace an interactive login or a verified delivery.
    pub(in crate::plugin_account_auth) fn probe_local(
        self: &Arc<Self>,
        revision: u64,
        key: LocalTarget,
        reuse: bool,
    ) -> Option<LocalProbe> {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision
            || (reuse
                && (state.local.get(&key).is_some_and(|(_, logout)| !logout)
                    || state.probes.contains_key(&key)))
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
        logout: bool,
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
        state.local.insert(probe.key.clone(), (cancel, logout));
        Some(ticket)
    }

    // Replay never supersedes an interactive operation, including a logout being committed.
    pub(in crate::plugin_account_auth) fn resume_local(
        &self,
        revision: u64,
        key: &LocalTarget,
        logout: bool,
    ) -> Option<watch::Receiver<()>> {
        let mut state = self.state.lock().expect("pending plugin logins");
        if state.revision != revision
            || state.probes.contains_key(key)
            || state.local.contains_key(key)
            || state.local.len() >= LOCAL_TARGET_LIMIT
        {
            return None;
        }
        let (cancel, ticket) = watch::channel(());
        state.local.insert(key.clone(), (cancel, logout));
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

    // Both maps are bounded by LOCAL_TARGET_LIMIT. At capacity the worker
    // waits for a release without opening the outbox.
    pub(in crate::plugin_account_auth) fn replay_exclusions(&self) -> Option<Vec<LocalTarget>> {
        let state = self.state.lock().expect("pending plugin logins");
        (state.local.len() < LOCAL_TARGET_LIMIT).then(|| {
            state
                .local
                .keys()
                .chain(state.probes.keys())
                .cloned()
                .collect()
        })
    }

    pub(in crate::plugin_account_auth) fn local_pending(&self, key: &LocalTarget) -> bool {
        self.state
            .lock()
            .expect("pending plugin logins")
            .local
            .get(key)
            .is_some_and(|(_, logout)| !logout)
    }
}
