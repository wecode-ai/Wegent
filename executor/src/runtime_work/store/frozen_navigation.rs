// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::{collections::VecDeque, sync::Weak};
use tokio::sync::OnceCell;

type Rows = OnceCell<Vec<(i64, Value)>>;
// The presentation index identifies the frozen prefix but never owns its data.
// Concurrent readers share an in-flight request even for an oversized result.
pub(super) type FrozenRows = Arc<Mutex<Weak<Rows>>>;

const MAX_PREFIXES: usize = 64;
const MAX_ROWS: usize = 32 * 1024;
const MAX_ENCODED_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Cache {
    retained: VecDeque<(Arc<Rows>, usize, usize)>,
    rows: usize,
    bytes: usize,
}

fn reader(slot: &FrozenRows) -> io::Result<Arc<Rows>> {
    let mut slot = slot
        .lock()
        .map_err(|_| io::Error::other("Navigation slot is poisoned"))?;
    if let Some(existing) = slot.upgrade() {
        return Ok(existing);
    }
    let rows = Arc::new(OnceCell::new());
    *slot = Arc::downgrade(&rows);
    Ok(rows)
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn frozen_navigation_slot(
        &self,
        task: &str,
        segment: &str,
    ) -> io::Result<Arc<Rows>> {
        let slot = self
            .read_indexed_task(task, |link, positions| {
                (link.active_segment_id.as_deref() == Some(segment))
                    .then(|| positions.frozen.clone())
            })
            .flatten()
            .ok_or_else(|| io::Error::other("Conversation changed while reading navigation"))?;
        reader(&slot)
    }

    pub(in crate::runtime_work) fn retain_frozen_navigation(
        &self,
        slot: &Arc<Rows>,
        rows: usize,
        bytes: usize,
    ) -> io::Result<()> {
        if rows > MAX_ROWS || bytes > MAX_ENCODED_BYTES {
            return Ok(());
        }
        // Drop large JSON values outside all store and cache locks. A concurrent
        // reader keeps its own reference and can still finish a complete jump.
        let mut retired = Vec::new();
        let mut cache = self
            .navigation_cache
            .lock()
            .map_err(|_| io::Error::other("Navigation cache is poisoned"))?;
        while cache.retained.len() >= MAX_PREFIXES
            || cache.rows + rows > MAX_ROWS
            || cache.bytes + bytes > MAX_ENCODED_BYTES
        {
            let (previous, count, size) = cache
                .retained
                .pop_front()
                .ok_or_else(|| io::Error::other("Inconsistent navigation cache size"))?;
            cache.rows -= count;
            cache.bytes -= size;
            retired.push(previous);
        }
        cache.retained.push_back((slot.clone(), rows, bytes));
        cache.rows += rows;
        cache.bytes += bytes;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_navigation_limits_preserve_in_flight_readers_and_release_idle_prefixes() {
        let home = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(home.path().join("index.json"));
        for (rows, bytes) in [(MAX_ROWS, 1), (1, MAX_ENCODED_BYTES)] {
            let slot = FrozenRows::default();
            let active = reader(&slot).unwrap();
            assert!(Arc::ptr_eq(&active, &reader(&slot).unwrap()));
            store
                .retain_frozen_navigation(&active, rows, bytes)
                .unwrap();
            let next = FrozenRows::default();
            store
                .retain_frozen_navigation(&reader(&next).unwrap(), 1, 1)
                .unwrap();
            assert!(Arc::ptr_eq(&active, &reader(&slot).unwrap()));
            drop(active);
            assert!(slot.lock().unwrap().upgrade().is_none());
            for (count, size) in [(MAX_ROWS + 1, 1), (1, MAX_ENCODED_BYTES + 1)] {
                store
                    .retain_frozen_navigation(&reader(&slot).unwrap(), count, size)
                    .unwrap();
                assert!(slot.lock().unwrap().upgrade().is_none());
                assert!(next.lock().unwrap().upgrade().is_some());
            }
        }
        let first = FrozenRows::default();
        store
            .retain_frozen_navigation(&reader(&first).unwrap(), 0, 0)
            .unwrap();
        for _ in 0..MAX_PREFIXES {
            store
                .retain_frozen_navigation(&Arc::default(), 0, 0)
                .unwrap();
        }
        assert!(first.lock().unwrap().upgrade().is_none());
    }
}
