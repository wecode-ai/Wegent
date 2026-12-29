//! Local action and replay reservations, fenced by the current account revision.
use super::*;
use crate::plugin_account_auth::AuthError;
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
    // Chat only needs to know when the current handoff settles. A failed
    // registration must also wake it so status can decide whether to prompt.
    pub(in crate::plugin_account_auth) async fn wait_for_chat_sync<
        F: std::future::Future<Output = Result<bool, AuthError>>,
    >(
        &self,
        revision: u64,
        id: u64,
        root: &std::path::Path,
        slug: &str,
        queued: impl Fn() -> F,
    ) -> Result<(), AuthError> {
        let local = (root.to_owned(), slug.to_owned());
        let mut owner = self.subscribe_owner();
        let waiting = self.registration_wait(revision, &(id, slug.to_owned()))?;
        loop {
            let changed = waiting.completed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            // A delivery can enqueue registration while its durable flag is
            // being cleared. Inspect the live queues after that read.
            let durable = queued().await?;
            let (delivery, registering) = {
                let state = self.state.lock().expect("pending plugin logins");
                if state.revision != revision {
                    return Err(AuthError("plugin_auth_execution_cancelled"));
                }
                let ticket = state
                    .local
                    .get(&local)
                    .and_then(|(sender, logout)| (!logout).then(|| sender.subscribe()));
                (ticket, state.registering(&waiting.key))
            };
            if let Some(mut ticket) = delivery {
                // Finishing, replacing or revoking this delivery closes its sender.
                let _ = ticket.changed().await;
            } else if registering || durable {
                tokio::select! {
                    _ = owner.changed() => {},
                    _ = changed => {},
                }
            } else if !changed.as_mut().enable() {
                // A staging commit may have released its ticket after the
                // durable read. Only accept an uninterrupted idle snapshot.
                return Ok(());
            }
        }
    }

    pub(in crate::plugin_account_auth) fn delivery_changed(
        &self,
        revision: u64,
        id: u64,
        slug: &str,
    ) {
        let state = self.state.lock().expect("pending plugin logins");
        if state.revision == revision && !state.completed.is_empty() {
            state.notify_completed(&(id, slug.to_owned()));
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn chat_waits_for_the_matching_delivery_and_registration_even_on_failure() {
        let logins = Arc::new(PendingLogins::default());
        let key = (PathBuf::from("plugin"), "mail".to_owned());
        let ticket = logins.resume_local(0, &key, false).unwrap();
        let queued = std::cell::Cell::new(None);
        let staged = Notify::new();
        let cleared = Notify::new();
        let mut chat = Box::pin(logins.wait_for_chat_sync(0, 42, &key.0, &key.1, || async {
            if queued.get().is_none() {
                if ticket.has_changed().is_ok() {
                    // The read started before the local write was committed.
                    staged.notified().await;
                    return Ok(false);
                }
                cleared.notified().await;
            }
            Ok(queued.get().unwrap())
        }));
        assert!(futures_util::poll!(&mut chat).is_pending());
        queued.set(Some(true));
        logins.delivery_changed(0, 42, &key.1);
        logins.finish_local(&key, Some(&ticket));
        staged.notify_one();
        // The retry is durable, but the next delivery does not yet own a ticket.
        assert!(futures_util::poll!(&mut chat).is_pending());
        queued.set(None);
        logins.delivery_changed(0, 42, &key.1);
        assert!(futures_util::poll!(&mut chat).is_pending());
        // Registration starts before the durable read returns false.
        logins.submit(42, key.1.clone());
        queued.set(Some(false));
        cleared.notify_one();
        assert!(futures_util::poll!(&mut chat).is_pending());
        logins
            .take()
            .finish(&(42, key.1.clone()), LoginOutcome::Finished);
        assert_eq!(chat.await, Ok(()));
        assert!(logins.state.lock().unwrap().completed.is_empty());
    }
}
