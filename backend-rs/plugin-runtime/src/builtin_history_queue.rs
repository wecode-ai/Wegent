//! Bounded, account-coalesced admission for the Socket.IO history worker.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};

use brz_mysql::{MysqlError, MysqlResult};
use tokio::sync::mpsc;

#[derive(Default)]
struct Pending {
    accounts: BTreeMap<i64, BTreeMap<i64, PendingDevice>>,
    devices: usize,
    revision: u64,
    closed: bool,
}

struct PendingDevice {
    device_id: String,
    revision: u64,
}

#[derive(Default)]
struct Shared {
    sender: OnceLock<mpsc::Sender<i64>>,
    pending: Mutex<Pending>,
}

/// Shared by route state and the startup-owned worker; completed accounts leave no cache.
#[derive(Clone, Default)]
pub struct BuiltinHistoryQueue(Arc<Shared>);

/// An admission revision prevents a completion from dropping a later wakeup.
pub struct BuiltinHistoryDevice {
    pub record_id: i64,
    pub device_id: String,
    revision: u64,
}

fn unavailable() -> MysqlError {
    MysqlError::InvalidQuery {
        reason: "plugin_write_unavailable".into(),
    }
}

fn busy() -> MysqlError {
    MysqlError::InvalidQuery {
        reason: "plugin_write_busy".into(),
    }
}

impl BuiltinHistoryQueue {
    pub const CAPACITY: usize = 256;

    pub fn install(&self, sender: mpsc::Sender<i64>) -> MysqlResult<()> {
        self.0.sender.set(sender).map_err(|_| unavailable())
    }

    /// Admit one device without waiting for a history scan or creating a task.
    pub fn request(&self, user_id: i64, record_id: i64, device_id: &str) -> MysqlResult<()> {
        let sender = self.0.sender.get().ok_or_else(unavailable)?;
        if sender.is_closed() {
            return Err(unavailable());
        }
        let mut pending = self.0.pending.lock().map_err(|_| unavailable())?;
        if pending.closed {
            return Err(unavailable());
        }
        let new_account = !pending.accounts.contains_key(&user_id);
        let new_device = !pending
            .accounts
            .get(&user_id)
            .is_some_and(|devices| devices.contains_key(&record_id));
        if new_device && pending.devices == Self::CAPACITY {
            return Err(busy());
        }
        pending.revision = pending.revision.checked_add(1).ok_or_else(busy)?;
        let revision = pending.revision;
        pending.accounts.entry(user_id).or_default().insert(
            record_id,
            PendingDevice {
                device_id: device_id.to_owned(),
                revision,
            },
        );
        pending.devices += usize::from(new_device);
        if new_account && let Err(error) = sender.try_send(user_id) {
            pending.accounts.remove(&user_id);
            pending.devices -= 1;
            return Err(if matches!(error, mpsc::error::TrySendError::Closed(_)) {
                unavailable()
            } else {
                busy()
            });
        }
        Ok(())
    }

    /// Snapshot one bounded pass; later wakeups remain admitted for the next pass.
    pub fn devices(&self, user_id: i64) -> MysqlResult<Vec<BuiltinHistoryDevice>> {
        let pending = self.0.pending.lock().map_err(|_| unavailable())?;
        Ok(pending
            .accounts
            .get(&user_id)
            .into_iter()
            .flat_map(|devices| devices.iter())
            .map(|(record_id, device)| BuiltinHistoryDevice {
                record_id: *record_id,
                device_id: device.device_id.clone(),
                revision: device.revision,
            })
            .collect())
    }

    pub fn finish_account(&self, user_id: i64) -> MysqlResult<bool> {
        let mut pending = self.0.pending.lock().map_err(|_| unavailable())?;
        let finished = pending
            .accounts
            .get(&user_id)
            .is_none_or(BTreeMap::is_empty);
        if finished {
            pending.accounts.remove(&user_id);
        }
        Ok(finished)
    }

    pub fn complete_device(
        &self,
        user_id: i64,
        completed: &BuiltinHistoryDevice,
    ) -> MysqlResult<()> {
        let mut pending = self.0.pending.lock().map_err(|_| unavailable())?;
        if let Some(devices) = pending.accounts.get_mut(&user_id)
            && devices
                .get(&completed.record_id)
                .is_some_and(|device| device.revision == completed.revision)
        {
            devices.remove(&completed.record_id);
            pending.devices -= 1;
        }
        Ok(())
    }

    pub fn close(&self) {
        if let Ok(mut pending) = self.0.pending.lock() {
            pending.closed = true;
            pending.accounts.clear();
            pending.devices = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn coalesces_accounts_and_preserves_a_wakeup_during_dispatch() {
        let queue = BuiltinHistoryQueue::default();
        assert!(queue.request(7, 71, "cloud-a").is_err());
        let (sender, mut receiver) = mpsc::channel(4);
        queue.install(sender).unwrap();
        queue.request(7, 71, "cloud-a").unwrap();
        queue.clone().request(7, 72, "cloud-b").unwrap();
        assert_eq!(receiver.recv().await, Some(7));
        assert!(receiver.try_recv().is_err());
        let mut pass = queue.devices(7).unwrap().into_iter();
        let first = pass.next().unwrap();
        let remaining = pass.next().unwrap();
        queue.request(7, first.record_id, "cloud-renamed").unwrap();
        queue.complete_device(7, &first).unwrap();
        let newer = queue.devices(7).unwrap().into_iter().next().unwrap();
        assert_eq!(newer.record_id, first.record_id);
        assert_eq!(newer.device_id, "cloud-renamed");
        assert!(!queue.finish_account(7).unwrap());
        queue.complete_device(7, &newer).unwrap();
        assert_eq!(remaining.device_id, "cloud-b");
        queue.complete_device(7, &remaining).unwrap();
        assert!(queue.finish_account(7).unwrap());
        queue.request(7, 71, "cloud-a").unwrap();
        assert_eq!(receiver.recv().await, Some(7));
    }

    #[tokio::test]
    async fn counts_inflight_devices_and_releases_admission_after_dispatch() {
        let queue = BuiltinHistoryQueue::default();
        let (sender, _receiver) = mpsc::channel(4);
        queue.install(sender).unwrap();
        for index in 0..BuiltinHistoryQueue::CAPACITY {
            queue
                .request(7, index as i64, &format!("cloud-{index:03}"))
                .unwrap();
        }
        let inflight = queue.devices(7).unwrap().into_iter().next().unwrap();
        assert!(queue.request(8, 81, "cloud-overflow").is_err());
        queue
            .request(7, inflight.record_id, &inflight.device_id)
            .unwrap();
        let current = queue.devices(7).unwrap().into_iter().next().unwrap();
        queue.complete_device(7, &current).unwrap();
        queue.request(8, 81, "cloud-after-dispatch").unwrap();
        queue.close();
        assert!(queue.request(7, 71, "cloud-after-shutdown").is_err());
    }

    #[tokio::test]
    async fn rejected_channel_admission_does_not_leave_an_orphaned_account() {
        let queue = BuiltinHistoryQueue::default();
        let (sender, mut receiver) = mpsc::channel(1);
        queue.install(sender).unwrap();
        queue.request(7, 71, "cloud-a").unwrap();
        assert!(queue.request(8, 81, "cloud-b").is_err());
        assert_eq!(receiver.recv().await, Some(7));
        queue.request(8, 81, "cloud-b").unwrap();
        assert_eq!(receiver.recv().await, Some(8));
    }
}
