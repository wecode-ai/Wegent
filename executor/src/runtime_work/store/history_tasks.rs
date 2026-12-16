// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    cmp::Reverse,
    collections::{btree_map::Entry, BTreeMap, BTreeSet},
    ops::Bound::{Excluded, Unbounded},
};

use super::RuntimeTaskLink;

#[derive(Clone, Default)]
struct OrderedTasks {
    ids: BTreeSet<String>,
    by_recency: BTreeSet<(Reverse<i64>, String)>,
}

#[derive(Clone)]
pub(super) struct HistoryTasks<K>(BTreeMap<K, OrderedTasks>);

impl<K> Default for HistoryTasks<K> {
    fn default() -> Self {
        Self(BTreeMap::new())
    }
}

pub(super) fn position(task: &RuntimeTaskLink) -> Option<(i64, i64)> {
    let owner = task.runtime_handle["executionRequest"]["user_id"].as_i64()?;
    Some((owner, task.updated_at))
}

impl<K: Ord> HistoryTasks<K> {
    pub(super) fn update(
        &mut self,
        id: &str,
        previous: Option<(K, i64)>,
        current: Option<(K, i64)>,
    ) {
        if previous == current {
            return;
        }
        let id = id.to_owned();
        let key_changed =
            previous.as_ref().map(|(key, _)| key) != current.as_ref().map(|(key, _)| key);
        if let Some((owner, updated_at)) = previous {
            if let Entry::Occupied(mut entry) = self.0.entry(owner) {
                let tasks = entry.get_mut();
                if key_changed {
                    tasks.ids.remove(&id);
                }
                tasks.by_recency.remove(&(Reverse(updated_at), id.clone()));
                if tasks.ids.is_empty() {
                    entry.remove();
                }
            }
        }
        if let Some((owner, updated_at)) = current {
            let tasks = self.0.entry(owner).or_default();
            if key_changed {
                tasks.ids.insert(id.clone());
            }
            tasks.by_recency.insert((Reverse(updated_at), id));
        }
    }

    pub(super) fn ids_after(&self, owner: &K, after: &str) -> impl Iterator<Item = &String> {
        self.0
            .get(owner)
            .map(|tasks| tasks.ids.range::<str, _>((Excluded(after), Unbounded)))
            .into_iter()
            .flatten()
    }

    pub(super) fn ids(&self, owner: &K) -> impl Iterator<Item = &String> {
        self.0.get(owner).into_iter().flat_map(|tasks| &tasks.ids)
    }

    pub(super) fn ids_starting_at<'a>(
        &'a self,
        start: K,
        matches: impl Fn(&K) -> bool + 'a,
    ) -> impl Iterator<Item = &'a String> {
        self.0
            .range(start..)
            .take_while(move |(key, _)| matches(key))
            .flat_map(|(_, tasks)| &tasks.ids)
    }

    pub(super) fn recent_ids_after(
        &self,
        owner: &K,
        after: Option<(i64, &str)>,
    ) -> impl Iterator<Item = &String> {
        let start = after.map_or(Unbounded, |(time, id)| {
            Excluded((Reverse(time), id.to_owned()))
        });
        self.0
            .get(owner)
            .map(|tasks| tasks.by_recency.range((start, Unbounded)))
            .into_iter()
            .flatten()
            .map(|(_, id)| id)
    }
}
