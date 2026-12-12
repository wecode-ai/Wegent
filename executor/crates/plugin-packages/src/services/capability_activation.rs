// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::{
    atomic::{AtomicU64, Ordering},
    OnceLock,
};

use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

// Protect capability preparation and native session initialization, not model work.
// Keep one read lease per startup; nested reads can deadlock behind a writer.
struct ActivationCoordinator {
    lock: RwLock<()>,
    claude: RwLock<()>,
    revision: AtomicU64,
}

pub struct ActivationGuard<'a> {
    _claude: RwLockWriteGuard<'a, ()>,
    _shared: RwLockWriteGuard<'a, ()>,
}

impl ActivationCoordinator {
    const fn new() -> Self {
        Self {
            lock: RwLock::const_new(()),
            claude: RwLock::const_new(()),
            revision: AtomicU64::new(0),
        }
    }

    async fn begin_execution(&self) -> RwLockReadGuard<'_, ()> {
        self.lock.read().await
    }

    async fn activate(&self) -> ActivationGuard<'_> {
        // A publisher waiting for Codex config must leave Claude startup free.
        let shared = self.lock.write().await;
        let claude = self.claude.write().await;
        ActivationGuard {
            _claude: claude,
            _shared: shared,
        }
    }

    fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    fn mark_changed(&self) {
        self.revision.fetch_add(1, Ordering::AcqRel);
    }
}

static ACTIVATION: ActivationCoordinator = ActivationCoordinator::new();
static CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();
fn inventory_changes() -> &'static tokio::sync::watch::Sender<u64> {
    static CHANGES: OnceLock<tokio::sync::watch::Sender<u64>> = OnceLock::new();
    CHANGES.get_or_init(|| tokio::sync::watch::channel(0).0)
}

/// Fanout subscription independent of the application preparation permit.
pub fn subscribe_changes() -> tokio::sync::watch::Receiver<u64> {
    inventory_changes().subscribe()
}

pub async fn begin_execution() -> RwLockReadGuard<'static, ()> {
    ACTIVATION.begin_execution().await
}

pub fn try_begin_execution() -> Option<RwLockReadGuard<'static, ()>> {
    ACTIVATION.lock.try_read().ok()
}

pub async fn begin_claude_execution() -> RwLockReadGuard<'static, ()> {
    ACTIVATION.claude.read().await
}

pub async fn activate() -> ActivationGuard<'static> {
    ACTIVATION.activate().await
}

/// Serialize native Codex config writes with readers and capability publishers.
pub async fn activate_codex_config() -> RwLockWriteGuard<'static, ()> {
    ACTIVATION.lock.write().await
}

pub fn revision() -> u64 {
    ACTIVATION.revision()
}

// Call while holding the activation writer, including after partial publication.
pub fn mark_changed() {
    ACTIVATION.mark_changed();
    notify_changed();
}

/// Signal an inventory change that may require application-owned preparation.
pub fn notify_changed() {
    CHANGED.notify_one();
    inventory_changes().send_modify(|value| *value = value.wrapping_add(1));
}

/// Wait for the next inventory change without holding the activation lease.
pub async fn changed() {
    CHANGED.notified().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn activation_waits_for_every_session_preparation() {
        // Other tests must not enqueue global writers between these readers.
        let coordinator = ActivationCoordinator::new();
        let first = coordinator.begin_execution().await;
        let second = coordinator.begin_execution().await;
        assert!(coordinator.lock.try_write().is_err());
        drop(first);
        assert!(coordinator.lock.try_write().is_err());
        drop(second);
        let activation = coordinator.activate().await;
        assert!(coordinator.lock.try_read().is_err());
        assert!(coordinator.claude.try_read().is_err());
        let previous = coordinator.revision();
        coordinator.mark_changed();
        assert_eq!(coordinator.revision(), previous + 1);
        drop(activation);
        assert!(coordinator.lock.try_read().is_ok());
    }
}
