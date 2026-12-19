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
    revision: AtomicU64,
}

impl ActivationCoordinator {
    const fn new() -> Self {
        Self {
            lock: RwLock::const_new(()),
            revision: AtomicU64::new(0),
        }
    }

    async fn begin_execution(&self) -> RwLockReadGuard<'_, ()> {
        self.lock.read().await
    }

    async fn activate(&self) -> RwLockWriteGuard<'_, ()> {
        self.lock.write().await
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

/// Current manifest notification generation used to reject stale authentication work.
pub fn inventory_revision() -> u64 {
    *inventory_changes().borrow()
}

pub async fn begin_execution() -> RwLockReadGuard<'static, ()> {
    ACTIVATION.begin_execution().await
}

/// Serialize the short manifest commit with activation from a blocking worker.
pub(crate) fn maintenance_guard() -> RwLockReadGuard<'static, ()> {
    ACTIVATION.lock.blocking_read()
}

pub fn try_begin_execution() -> Option<RwLockReadGuard<'static, ()>> {
    ACTIVATION.lock.try_read().ok()
}

pub async fn activate() -> RwLockWriteGuard<'static, ()> {
    ACTIVATION.activate().await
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
        let previous = coordinator.revision();
        coordinator.mark_changed();
        assert_eq!(coordinator.revision(), previous + 1);
        drop(activation);
        assert!(coordinator.lock.try_read().is_ok());
    }
}
