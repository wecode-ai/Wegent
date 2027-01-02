// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tokio::sync::watch;

struct AcpBinding<T> {
    idle: Mutex<Option<BTreeMap<String, T>>>,
    revoked: watch::Sender<bool>,
}

type AcpBindings<T> = BTreeMap<(String, String), Arc<AcpBinding<T>>>;

/// Non-resumable sessions retain a live process while their task and provider binding exist.
pub(super) struct AcpSessions<T> {
    by_binding: Mutex<AcpBindings<T>>,
    pub(super) catalog: super::native_sessions::CatalogCache,
}

impl<T> Default for AcpSessions<T> {
    fn default() -> Self {
        Self {
            by_binding: Mutex::default(),
            catalog: Default::default(),
        }
    }
}

impl<T> AcpSessions<T> {
    pub(super) fn acquire(&self, instance: &str, revision: &str) -> AcpSessionLease<T> {
        let mut bindings = self.by_binding.lock().expect("ACP bindings poisoned");
        let binding = bindings
            .entry((instance.to_owned(), revision.to_owned()))
            .or_insert_with(|| {
                Arc::new(AcpBinding {
                    idle: Mutex::new(Some(BTreeMap::new())),
                    revoked: watch::Sender::new(false),
                })
            });
        AcpSessionLease(Arc::clone(binding))
    }

    pub(super) fn discard_task(&self, instance: &str, revision: &str, task: &str) {
        let binding = self
            .by_binding
            .lock()
            .expect("ACP bindings poisoned")
            .get(&(instance.to_owned(), revision.to_owned()))
            .cloned();
        if let Some(binding) = binding {
            drop(AcpSessionLease(binding).take(task));
        }
    }

    pub(super) fn clear_idle(&self, instance: &str, revision: &str) {
        let binding = self
            .by_binding
            .lock()
            .expect("ACP bindings poisoned")
            .get(&(instance.to_owned(), revision.to_owned()))
            .cloned();
        if let Some(binding) = binding {
            let retired = binding
                .idle
                .lock()
                .expect("ACP idle sessions poisoned")
                .as_mut()
                .map(std::mem::take);
            drop(retired);
        }
    }

    pub(super) fn invalidate(&self, instance: &str, revision: &str) {
        let binding = self
            .by_binding
            .lock()
            .expect("ACP bindings poisoned")
            .remove(&(instance.to_owned(), revision.to_owned()));
        if let Some(binding) = binding {
            binding.revoke();
        }
    }

    pub(super) fn invalidate_instance(&self, instance: &str) -> Vec<BTreeMap<String, T>> {
        // Tuple keys sort by instance first. Bound the range to that exact
        // string, excluding other providers with the same prefix.
        let start = (instance.to_owned(), String::new());
        let end = (format!("{instance}\0"), String::new());
        let bindings: Vec<_> = self
            .by_binding
            .lock()
            .expect("ACP bindings poisoned")
            .extract_if(start..end, |_, _| true)
            .collect();
        // Callers can release their transaction before reaping parked processes.
        bindings
            .into_iter()
            .filter_map(|(_, binding)| binding.revoke())
            .collect()
    }
}

impl<T> AcpBinding<T> {
    fn revoke(&self) -> Option<BTreeMap<String, T>> {
        let retired = self.idle.lock().expect("ACP idle sessions poisoned").take();
        self.revoked.send_replace(true);
        // Child cleanup may call into the OS. Do it outside the cache locks.
        retired
    }
}

pub(super) struct AcpSessionLease<T>(Arc<AcpBinding<T>>);

impl<T> AcpSessionLease<T> {
    pub(super) fn revocation(&self) -> watch::Receiver<bool> {
        self.0.revoked.subscribe()
    }

    pub(super) async fn revoked(&self) {
        let mut revoked = self.revocation();
        let _ = revoked.wait_for(|revoked| *revoked).await;
    }

    pub(super) fn take(&self, task: &str) -> Option<T> {
        self.0
            .idle
            .lock()
            .expect("ACP idle sessions poisoned")
            .as_mut()?
            .remove(task)
    }

    pub(super) fn park_if(&self, task: &str, session: T, can_continue: impl FnOnce() -> bool) {
        let replaced = {
            let mut idle = self.0.idle.lock().expect("ACP idle sessions poisoned");
            if let Some(idle) = idle.as_mut().filter(|_| can_continue()) {
                idle.insert(task.to_owned(), session)
            } else {
                Some(session)
            }
        };
        drop(replaced);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn revocation_reaches_active_leases_and_waiters_for_only_the_old_binding() {
        let sessions = AcpSessions::<()>::default();
        let old = sessions.acquire("local", "old");
        let other = sessions.acquire("local", "new");
        let wait = old.revoked();
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("An active binding was revoked prematurely"),
            _ = std::future::ready(()) => {}
        };
        sessions.invalidate("local", "old");
        tokio::time::timeout(std::time::Duration::from_secs(1), wait)
            .await
            .expect("A running turn must observe provider revocation");
        tokio::time::timeout(std::time::Duration::from_secs(1), old.revoked())
            .await
            .expect("A turn that starts observing late must still see provider revocation");
        tokio::select! {
            biased;
            _ = other.revoked() => panic!("Revoking one revision affected another"),
            _ = std::future::ready(()) => {}
        };
    }

    #[test]
    fn retiring_a_binding_drains_idle_sessions_and_rejects_late_turns() {
        let sessions = AcpSessions::default();
        let old = sessions.acquire("local", "old");
        let current = sessions.acquire("local", "current");
        let unrelated = sessions.acquire("another", "old");
        let retired = Arc::new(());
        old.park_if("task", Arc::clone(&retired), || true);
        current.park_if("task", Arc::new(()), || true);
        unrelated.park_if("other task", Arc::new(()), || true);

        sessions.invalidate("local", "old");
        assert_eq!(Arc::strong_count(&retired), 1);
        old.park_if(
            "active task that just finished",
            Arc::clone(&retired),
            || true,
        );
        assert_eq!(Arc::strong_count(&retired), 1);
        assert!(old.take("task").is_none());
        assert!(current.take("task").is_some());
        assert!(unrelated.take("other task").is_some());
    }

    #[test]
    fn archiving_drops_only_the_task_and_prevents_parking_after_archive() {
        let sessions = AcpSessions::default();
        let binding = sessions.acquire("local", "revision");
        binding.park_if("archived", 1, || true);
        binding.park_if("other", 2, || true);

        sessions.discard_task("local", "revision", "archived");
        binding.park_if("archived", 3, || false);
        assert_eq!(binding.take("archived"), None);
        assert_eq!(binding.take("other"), Some(2));

        binding.park_if("idle-a", 4, || true);
        binding.park_if("idle-b", 5, || true);
        sessions.clear_idle("local", "revision");
        assert_eq!(binding.take("idle-a"), None);
        assert_eq!(binding.take("idle-b"), None);
        assert!(!*binding.revocation().borrow());
    }
}
