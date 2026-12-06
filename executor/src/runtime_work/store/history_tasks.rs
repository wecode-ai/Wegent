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
struct OwnerTasks {
    ids: BTreeSet<String>,
    by_recency: BTreeSet<(Reverse<i64>, String)>,
}

#[derive(Clone, Default)]
pub(super) struct HistoryTasks(BTreeMap<i64, OwnerTasks>);

pub(super) fn position(task: &RuntimeTaskLink) -> Option<(i64, i64)> {
    let owner = task.runtime_handle["executionRequest"]["user_id"].as_i64()?;
    Some((owner, task.updated_at))
}

impl HistoryTasks {
    pub(super) fn update(
        &mut self,
        id: &str,
        previous: Option<(i64, i64)>,
        current: Option<(i64, i64)>,
    ) {
        if previous == current {
            return;
        }
        let id = id.to_owned();
        let owner_changed = previous.map(|(owner, _)| owner) != current.map(|(owner, _)| owner);
        if let Some((owner, updated_at)) = previous {
            if let Entry::Occupied(mut entry) = self.0.entry(owner) {
                let tasks = entry.get_mut();
                if owner_changed {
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
            if owner_changed {
                tasks.ids.insert(id.clone());
            }
            tasks.by_recency.insert((Reverse(updated_at), id));
        }
    }

    pub(super) fn ids_after(&self, owner: i64, after: &str) -> impl Iterator<Item = &String> {
        self.0
            .get(&owner)
            .map(|tasks| tasks.ids.range::<str, _>((Excluded(after), Unbounded)))
            .into_iter()
            .flatten()
    }

    pub(super) fn recent_ids_after(
        &self,
        owner: i64,
        after: Option<(i64, &str)>,
    ) -> impl Iterator<Item = &String> {
        let start = after.map_or(Unbounded, |(time, id)| {
            Excluded((Reverse(time), id.to_owned()))
        });
        self.0
            .get(&owner)
            .map(|tasks| tasks.by_recency.range((start, Unbounded)))
            .into_iter()
            .flatten()
            .map(|(_, id)| id)
    }
}
