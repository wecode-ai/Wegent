// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::{json, Value};
use tokio::time::Instant;
use uuid::Uuid;

use super::{encoding_error_response, transfer_chunk, CHUNK_BYTES};

// Match the workbench background refresh deadline. Never evict another reader's
// active snapshot to start a new transfer.
const LIFETIME: Duration = Duration::from_secs(30);
const MAX_IN_FLIGHT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default, Clone)]
pub(in crate::local::backend) struct TaskListTransfers {
    snapshots: Arc<Mutex<HashMap<String, Snapshot>>>,
}

struct Snapshot {
    bytes: Arc<Box<[u8]>>,
    next: usize,
    deadline: Instant,
    expiry: tokio::task::AbortHandle,
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        self.expiry.abort();
    }
}

impl TaskListTransfers {
    pub(super) fn start(&self, bytes: Vec<u8>) -> Value {
        let id = Uuid::new_v4().simple().to_string();
        let bytes = Arc::new(bytes.into_boxed_slice());
        let mut snapshots = self.snapshots.lock().unwrap();
        // Only envelopes over 980 KB get here, so the budget bounds the entry count too.
        let used: usize = snapshots
            .values()
            .map(|snapshot| snapshot.bytes.len())
            .sum();
        if bytes.len() > MAX_IN_FLIGHT_BYTES - used {
            return encoding_error_response(
                "runtime_rpc_response_too_large",
                "Cloud task list exceeds the available snapshot budget",
            );
        }
        let deadline = Instant::now() + LIFETIME;
        let weak = Arc::downgrade(&self.snapshots);
        let key = id.clone();
        let expiry = tokio::spawn(async move {
            tokio::time::sleep_until(deadline).await;
            if let Some(store) = weak.upgrade() {
                store.lock().unwrap().remove(&key);
            }
        });
        snapshots.insert(
            id.clone(),
            Snapshot {
                bytes: Arc::clone(&bytes),
                next: CHUNK_BYTES,
                deadline,
                expiry: expiry.abort_handle(),
            },
        );
        drop(snapshots);
        page(&id, &bytes, 0)
    }

    pub(in crate::local::backend) fn resume(&self, cursor: &Value) -> Value {
        let id = cursor["snapshotId"].as_str().unwrap_or_default();
        let mut snapshots = self.snapshots.lock().unwrap();
        if cursor["release"] == true {
            let removed = snapshots.remove(id);
            drop(snapshots);
            return json!({"success": true, "released": removed.is_some()});
        }
        let Some(snapshot) = snapshots
            .get_mut(id)
            .filter(|s| Instant::now() < s.deadline)
        else {
            return encoding_error_response(
                "task_list_expired",
                "Cloud task list snapshot expired",
            );
        };
        let offset = snapshot.next;
        if cursor["offset"].as_u64() != Some(offset as u64) {
            return encoding_error_response("bad_request", "Invalid cloud task list offset");
        }
        let bytes = Arc::clone(&snapshot.bytes);
        snapshot.next += CHUNK_BYTES;
        if snapshot.next >= bytes.len() {
            snapshots.remove(id);
        }
        drop(snapshots);
        page(id, &bytes, offset)
    }
}

fn page(id: &str, bytes: &[u8], offset: usize) -> Value {
    let end = bytes.len().min(offset + CHUNK_BYTES);
    json!({
        "success": true,
        "taskListProtocolVersion": 1,
        "transfer": transfer_chunk(id, offset, bytes.len(), &bytes[offset..end]),
    })
}
