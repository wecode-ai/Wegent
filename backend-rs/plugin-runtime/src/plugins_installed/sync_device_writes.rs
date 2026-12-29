// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Per-installation plugin sync preparation and acknowledgement persistence.
//!
//! Each independent plugin installation acquires its own Redis write lease and
//! commits in a short READ COMMITTED transaction so a contended or row-locked
//! installation never holds unrelated plugins' leases or shared account state.

use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashMap, VecDeque, hash_map::Entry};
use std::future::Future;
use std::sync::Arc;

use brz_mysql::{FromMysqlRow, MysqlIsolationLevel, MysqlResult, MysqlTransactionOptions};
use futures_util::stream::{FuturesUnordered, StreamExt};
use serde_json::Value;
use tokio::time::{Instant, timeout_at};

use crate::PluginState;
use crate::device_identity::{DeviceBinding, DeviceIdentitySnapshot};

use super::super::catalog_reconcile::reconcile_installed_catalog_refs;
use super::super::plugin_sync_protocol::plugin_receipt_retry_delay;
use super::super::record_sync_result::{
    SyncResult, record_device_sync_result_for_installs_with_devices,
};
use super::super::write_coordination::{
    ACQUIRE_WAIT, BatchLeasePoll, PluginWriteLease, complete_plugin_write, coordination_error,
    plugin_write_error_code,
};
use super::DesiredInstalledKind;
use super::ensure_pending_for_installs;

/// Cap concurrent per-installation write tasks per sync batch so large plugin
/// lists never fan out into unbounded detached Tokio tasks or simultaneous
/// Redis/MySQL lock bursts while preserving per-plugin isolation.
pub(super) const MAX_CONCURRENT_INSTALLATION_WRITES: usize = 8;

const INITIAL_RECEIPT_RETRY_BACKOFF_MS: u64 = 10;

struct InstallationWrite<C, F> {
    context: C,
    poll: Arc<BatchLeasePoll>,
    attempt: F,
    sequence: u64,
    backoff_ms: u64,
}

struct DelayedWrite<C, F> {
    ready_at: Instant,
    sequence: u64,
    write: InstallationWrite<C, F>,
}

impl<C, F> PartialEq for DelayedWrite<C, F> {
    fn eq(&self, other: &Self) -> bool {
        self.ready_at == other.ready_at && self.sequence == other.sequence
    }
}

impl<C, F> Eq for DelayedWrite<C, F> {}

impl<C, F> PartialOrd for DelayedWrite<C, F> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl<C, F> Ord for DelayedWrite<C, F> {
    fn cmp(&self, other: &Self) -> Ordering {
        self.ready_at
            .cmp(&other.ready_at)
            .then_with(|| self.sequence.cmp(&other.sequence))
    }
}

async fn run_installation_write<C, F, Fut, T>(
    mut write: InstallationWrite<C, F>,
) -> (InstallationWrite<C, F>, MysqlResult<T>)
where
    F: FnMut(Arc<BatchLeasePoll>) -> Fut,
    Fut: Future<Output = MysqlResult<T>>,
{
    let outcome = (write.attempt)(Arc::clone(&write.poll)).await;
    (write, outcome)
}

/// Run independent installation writes with at most
/// `MAX_CONCURRENT_INSTALLATION_WRITES` attempts in flight. Retryable failures
/// release their slot before the backoff sleep so a busy installation cannot
/// starve a free one; each attempt keeps its slot until lease cleanup finishes.
pub(super) async fn run_bounded_installation_writes<C, F, Fut, T>(
    writes: impl IntoIterator<Item = (C, F)>,
    deadline: Instant,
    retry_busy: bool,
) -> Vec<(C, MysqlResult<T>)>
where
    F: FnMut(Arc<BatchLeasePoll>) -> Fut,
    Fut: Future<Output = MysqlResult<T>>,
{
    let mut ready: VecDeque<InstallationWrite<C, F>> = writes
        .into_iter()
        .enumerate()
        .map(|(sequence, (context, attempt))| InstallationWrite {
            context,
            poll: Arc::default(),
            attempt,
            sequence: sequence as u64,
            backoff_ms: INITIAL_RECEIPT_RETRY_BACKOFF_MS,
        })
        .collect();
    let mut delayed: BinaryHeap<Reverse<DelayedWrite<C, F>>> = BinaryHeap::new();
    let mut in_flight = FuturesUnordered::new();
    let mut outcomes = Vec::with_capacity(ready.len());
    loop {
        while in_flight.len() < MAX_CONCURRENT_INSTALLATION_WRITES {
            let Some(write) = ready.pop_front() else {
                break;
            };
            if Instant::now() >= deadline {
                outcomes.push((write.context, Err(coordination_error("plugin_write_busy"))));
                continue;
            }
            in_flight.push(run_installation_write(write));
        }
        if in_flight.is_empty() {
            let Some(next_ready) = delayed.peek().map(|entry| entry.0.ready_at) else {
                break;
            };
            if Instant::now() >= deadline {
                while let Some(Reverse(entry)) = delayed.pop() {
                    let write = entry.write;
                    outcomes.push((write.context, Err(coordination_error("plugin_write_busy"))));
                }
                break;
            }
            tokio::time::sleep_until(next_ready).await;
            release_due_writes(&mut ready, &mut delayed);
            continue;
        }
        let next_ready = if in_flight.len() < MAX_CONCURRENT_INSTALLATION_WRITES {
            delayed.peek().map(|entry| entry.0.ready_at)
        } else {
            None
        };
        let settled = if let Some(next_ready) = next_ready
            && next_ready < deadline
            && Instant::now() < deadline
        {
            tokio::select! {
                settled = in_flight.next() => settled,
                () = tokio::time::sleep_until(next_ready) => {
                    release_due_writes(&mut ready, &mut delayed);
                    continue;
                }
            }
        } else {
            in_flight.next().await
        };
        let Some((mut write, outcome)) = settled else {
            continue;
        };
        let next_poll = match &outcome {
            Err(error) if plugin_write_error_code(error) == Some("plugin_write_busy") => {
                write.poll.next_poll()
            }
            _ => None,
        };
        let ready_at = next_poll.or_else(|| {
            if !retry_busy {
                return None;
            }
            plugin_receipt_retry_delay(&outcome, true, &mut write.backoff_ms)
                .map(|delay| (Instant::now() + delay).min(deadline))
        });
        if let Some(ready_at) = ready_at {
            delayed.push(Reverse(DelayedWrite {
                ready_at,
                sequence: write.sequence,
                write,
            }));
        } else {
            outcomes.push((write.context, outcome));
        }
    }
    outcomes
}

fn release_due_writes<C, F>(
    ready: &mut VecDeque<InstallationWrite<C, F>>,
    delayed: &mut BinaryHeap<Reverse<DelayedWrite<C, F>>>,
) {
    let now = Instant::now();
    while delayed.peek().is_some_and(|entry| entry.0.ready_at <= now) {
        if let Some(Reverse(entry)) = delayed.pop() {
            ready.push_back(entry.write);
        }
    }
}

/// Candidate `InstalledPlugin` rows for account-wide sync preparation.
const SYNC_TARGET_INSTALLATIONS_QUERY: &str = "SELECT kinds.id AS kinds_id, kinds.json AS kinds_json \
     FROM kinds WHERE kinds.user_id = ? AND kinds.kind = 'InstalledPlugin' \
     AND kinds.namespace = 'default' AND (kinds.is_active = true OR EXISTS \
     (SELECT 1 FROM plugin_device_installations WHERE user_id = ? \
      AND installed_kind_id = kinds.id)) ORDER BY kinds.id";

/// Active or device-referenced `InstalledPlugin` IDs for an account.
const SYNC_TARGET_INSTALLATION_IDS_QUERY: &str = "SELECT kinds.id FROM kinds \
     WHERE kinds.user_id = ? AND kinds.kind = 'InstalledPlugin' \
     AND kinds.namespace = 'default' AND (kinds.is_active = true OR EXISTS \
     (SELECT 1 FROM plugin_device_installations WHERE user_id = ? \
      AND installed_kind_id = kinds.id)) ORDER BY kinds.id";

#[derive(FromMysqlRow)]
struct SyncInstallationId {
    id: i64,
}

pub(super) fn parse_int(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|raw| raw.trim().parse().ok()))
}

struct DisjointSets {
    parent: Vec<usize>,
    rank: Vec<u8>,
}

impl DisjointSets {
    fn new(len: usize) -> Self {
        Self {
            parent: (0..len).collect(),
            rank: vec![0; len],
        }
    }

    fn find(&mut self, mut node: usize) -> usize {
        let mut root = node;
        while self.parent[root] != root {
            root = self.parent[root];
        }
        while self.parent[node] != root {
            let next = self.parent[node];
            self.parent[node] = root;
            node = next;
        }
        root
    }

    fn union(&mut self, a: usize, b: usize) {
        let mut root_a = self.find(a);
        let mut root_b = self.find(b);
        if root_a == root_b {
            return;
        }
        if self.rank[root_a] < self.rank[root_b] {
            std::mem::swap(&mut root_a, &mut root_b);
        }
        self.parent[root_b] = root_a;
        if self.rank[root_a] == self.rank[root_b] {
            self.rank[root_a] += 1;
        }
    }
}

/// Group installations that share a marketplace catalog identity so stale
/// duplicate rows still deduplicate atomically while unrelated plugins stay
/// isolated to independent write leases.
pub(super) fn group_preparation_installations(rows: Vec<DesiredInstalledKind>) -> Vec<Vec<i64>> {
    let mut sets = DisjointSets::new(rows.len());
    let mut by_plugin_id: HashMap<i64, usize> = HashMap::new();
    let mut by_catalog_key: HashMap<(String, String), usize> = HashMap::new();

    for (index, row) in rows.iter().enumerate() {
        let source = row.json.pointer("/spec/source");
        let is_marketplace =
            source.and_then(|s| s.get("type")).and_then(Value::as_str) == Some("marketplace");
        let catalog_key = is_marketplace
            .then(|| {
                let plugin_key = source
                    .and_then(|s| s.get("pluginKey"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|key| !key.is_empty())?;
                let marketplace = source
                    .and_then(|s| s.get("marketplace"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or_default();
                Some((marketplace.to_lowercase(), plugin_key.to_lowercase()))
            })
            .flatten();
        let plugin_id = is_marketplace
            .then(|| row.json.pointer("/spec/pluginId").and_then(parse_int))
            .flatten();

        if let Some(id) = plugin_id {
            match by_plugin_id.entry(id) {
                Entry::Occupied(entry) => sets.union(*entry.get(), index),
                Entry::Vacant(entry) => {
                    entry.insert(index);
                }
            }
        }
        if let Some(key) = catalog_key {
            match by_catalog_key.entry(key) {
                Entry::Occupied(entry) => sets.union(*entry.get(), index),
                Entry::Vacant(entry) => {
                    entry.insert(index);
                }
            }
        }
    }

    let mut groups: Vec<Vec<i64>> = vec![Vec::new(); rows.len()];
    for (index, row) in rows.into_iter().enumerate() {
        let root = sets.find(index);
        groups[root].push(row.id);
    }

    let mut result: Vec<Vec<i64>> = groups
        .into_iter()
        .filter(|group| !group.is_empty())
        .map(|mut group| {
            group.sort_unstable();
            group.dedup();
            group
        })
        .collect();
    result.sort_by_key(|group| group[0]);
    result
}

pub(super) async fn ensure_sync_state_until(
    state: &PluginState,
    user_id: i64,
    deadline: Instant,
) -> MysqlResult<()> {
    use super::super::plugin_sync_protocol::{initialize_sync_state, sync_state_exists};
    if timeout_at(deadline, sync_state_exists(&state.mysql, user_id))
        .await
        .map_err(|_| coordination_error("plugin_write_busy"))??
    {
        return Ok(());
    }
    let mysql = state.mysql.clone();
    let redis = state.redis.clone();
    complete_plugin_write(&state.write_tracker, async move {
        let lease = PluginWriteLease::acquire_names_until(
            redis.as_ref(),
            user_id,
            vec!["@sync-init".into()],
            ACQUIRE_WAIT,
            deadline,
        )
        .await?;
        initialize_sync_state(&mysql, user_id, lease, Some(deadline)).await
    })
    .await
}

/// Reconcile catalog references and pending device rows per installation group
/// so a blocked row on one plugin never holds another plugin's write lease.
pub(in crate::plugins_installed) async fn prepare_device_plugins_until(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    deadline: Instant,
    retry_busy: bool,
) -> MysqlResult<usize> {
    prepare_device_plugins_for_target_until(state, user_id, device_id, deadline, retry_busy, None)
        .await
}

pub(in crate::plugins_installed) async fn prepare_bound_device_plugins_until(
    state: &PluginState,
    user_id: i64,
    binding: &DeviceBinding,
    deadline: Instant,
    retry_busy: bool,
) -> MysqlResult<usize> {
    prepare_device_plugins_for_target_until(
        state,
        user_id,
        binding.canonical_id(),
        deadline,
        retry_busy,
        Some(binding),
    )
    .await
}

async fn prepare_device_plugins_for_target_until(
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    deadline: Instant,
    retry_busy: bool,
    binding: Option<&DeviceBinding>,
) -> MysqlResult<usize> {
    if let Some(binding) = binding
        && !timeout_at(deadline, binding.validate_on(&mut &state.mysql, user_id))
            .await
            .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?
    {
        return Err(coordination_error("device_binding_changed"));
    }
    ensure_sync_state_until(state, user_id, deadline).await?;
    let rows: Vec<DesiredInstalledKind> = timeout_at(
        deadline,
        state
            .mysql
            .fetch_all(SYNC_TARGET_INSTALLATIONS_QUERY, (user_id, user_id)),
    )
    .await
    .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?;
    let groups = group_preparation_installations(rows);
    if groups.is_empty() {
        return Ok(0);
    }
    let mut devices = timeout_at(
        deadline,
        DeviceIdentitySnapshot::load_for_user(&state.mysql, user_id),
    )
    .await
    .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?;
    if let Some(binding) = binding {
        binding.pin_snapshot(&mut devices);
    }
    let devices = Arc::new(devices);
    let state = Arc::new(state.clone());
    let writes = groups.into_iter().map(|group| {
        let devices = Arc::clone(&devices);
        let state = Arc::clone(&state);
        let device_id = device_id.to_owned();
        let binding = binding.cloned();
        let group = Arc::new(group);
        ((), move |poll| {
            prepare_installation_group(
                Arc::clone(&state),
                user_id,
                device_id.clone(),
                (Arc::clone(&group), poll),
                Arc::clone(&devices),
                deadline,
                binding.clone(),
            )
        })
    });
    let mut pending_count = 0usize;
    let mut failure = None;
    for (_, outcome) in run_bounded_installation_writes(writes, deadline, retry_busy).await {
        match outcome {
            Ok(changed) => pending_count += changed,
            Err(error) => failure = Some(error),
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(pending_count),
    }
}

async fn prepare_installation_group(
    state: Arc<PluginState>,
    user_id: i64,
    device_id: String,
    (group_ids, poll): (Arc<Vec<i64>>, Arc<BatchLeasePoll>),
    devices: Arc<DeviceIdentitySnapshot>,
    deadline: Instant,
    binding: Option<DeviceBinding>,
) -> MysqlResult<usize> {
    let tracker = Arc::clone(&state.write_tracker);
    // Cancellation (including graceful shutdown) must not drop an acquired
    // Redis write lease before its short transaction commits or rolls back and
    // releases the lease.
    complete_plugin_write(&tracker, async move {
        let mut lease = poll
            .acquire(
                &state.mysql,
                state.redis.as_ref(),
                user_id,
                group_ids.as_slice(),
                deadline,
            )
            .await?;
        lease.deadline = lease.deadline.min(deadline);
        let outcome = timeout_at(
            deadline,
            state.mysql.with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |transaction| {
                    let mut session = &mut *transaction;
                    if let Some(binding) = binding.as_ref()
                        && !binding.validate_on(&mut session, user_id).await?
                    {
                        return Err(coordination_error("device_binding_changed"));
                    }
                    let revisions = lease.read_plugin_revisions(&mut *session).await?;
                    lease.verify_owned().await?;
                    let repaired = reconcile_installed_catalog_refs(
                        &mut session,
                        state.redis.as_ref(),
                        &state.entity_resolvers,
                        user_id,
                        lease.installation_ids(),
                    )
                    .await?;
                    lease.verify_owned().await?;
                    let changed = ensure_pending_for_installs(
                        &mut session,
                        user_id,
                        &device_id,
                        Some(&lease),
                        lease.installation_ids(),
                        Some(devices.as_ref()),
                    )
                    .await?;
                    // Lock this installation's row before touching shared PluginSyncState.
                    lease
                        .commit_plugin_revisions(&mut *session, revisions)
                        .await?;
                    if !repaired.renamed_names.is_empty() {
                        super::super::builtin_cloud::history_cache::invalidate(
                            &mut session,
                            user_id,
                            &repaired.renamed_names,
                        )
                        .await?;
                    } else if repaired.count > 0 {
                        super::super::plugin_sync_protocol::touch_desired_state(
                            &mut session,
                            user_id,
                        )
                        .await?;
                    }
                    lease.verify_owned().await?;
                    Ok(changed)
                },
            ),
        )
        .await
        .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")));
        lease.release().await;
        outcome
    })
    .await
}

/// Share the receipt budget across independent per-installation writers without
/// cancelling any writer during lease cleanup.
pub(in crate::plugins_installed) async fn record_sync_result_until(
    state: &PluginState,
    user_id: i64,
    result: &SyncResult,
    installed_ids: Option<&[i64]>,
    deadline: Instant,
) -> MysqlResult<()> {
    ensure_sync_state_until(state, user_id, deadline).await?;
    let target_ids: Vec<i64> = match installed_ids {
        Some(ids) => {
            let mut ids = ids.to_vec();
            ids.sort_unstable();
            ids.dedup();
            ids
        }
        None => {
            let installations: Vec<SyncInstallationId> = timeout_at(
                deadline,
                state
                    .mysql
                    .fetch_all(SYNC_TARGET_INSTALLATION_IDS_QUERY, (user_id, user_id)),
            )
            .await
            .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?;
            installations.into_iter().map(|row| row.id).collect()
        }
    };
    if target_ids.is_empty() {
        return Ok(());
    }
    let devices = timeout_at(
        deadline,
        DeviceIdentitySnapshot::load_for_user(&state.mysql, user_id),
    )
    .await
    .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))?;
    let devices = Arc::new(devices);
    let state = Arc::new(state.clone());
    let shared_result = Arc::new(result.clone());
    // Bound concurrent per-installation tasks so a large plugin catalog cannot
    // spawn unbounded detached Tokio tasks while independent plugins still make
    // progress around one contended lease. Collecting the full stream drains
    // every in-flight write even after individual failures.
    let writes = target_ids.into_iter().map(|installed_id| {
        let devices = Arc::clone(&devices);
        let shared_result = Arc::clone(&shared_result);
        let state = Arc::clone(&state);
        (installed_id, move |poll| {
            persist_installation_sync_result(
                Arc::clone(&state),
                user_id,
                Arc::clone(&shared_result),
                installed_id,
                poll,
                Arc::clone(&devices),
                deadline,
            )
        })
    });
    let mut failure = None;
    for (installed_id, outcome) in run_bounded_installation_writes(writes, deadline, true).await {
        if let Err(error) = outcome {
            tracing::error!(
                %error,
                user_id,
                installed_id,
                device_id = result.device_id,
                "Plugin sync acknowledgement remains pending"
            );
            failure = Some(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

async fn persist_installation_sync_result(
    state: Arc<PluginState>,
    user_id: i64,
    result: Arc<SyncResult>,
    installed_id: i64,
    poll: Arc<BatchLeasePoll>,
    devices: Arc<DeviceIdentitySnapshot>,
    deadline: Instant,
) -> MysqlResult<()> {
    let tracker = Arc::clone(&state.write_tracker);
    // A complete ACK still commits one installation at a time. Other plugins
    // stay writable while this one waits for a foreground writer. Each retry
    // revalidates current state without replaying the executed device RPC.
    // Run the lease-holding write inside `complete_plugin_write` so task
    // cancellation or shutdown never orphans the 180s Redis write lease.
    complete_plugin_write(&tracker, async move {
        let mut lease = poll
            .acquire(
                &state.mysql,
                state.redis.as_ref(),
                user_id,
                &[installed_id],
                deadline,
            )
            .await?;
        lease.deadline = lease.deadline.min(deadline);
        let outcome = timeout_at(
            deadline,
            state.mysql.with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |transaction| {
                    let mut session = &mut *transaction;
                    // Wait for this installation before the ACK locks shared account state.
                    // Both the revision and receipt roll back if the write loses its lease.
                    let revisions = lease.read_plugin_revisions(&mut *session).await?;
                    lease
                        .commit_plugin_revisions(&mut *session, revisions)
                        .await?;
                    record_device_sync_result_for_installs_with_devices(
                        &mut session,
                        user_id,
                        result.as_ref(),
                        Some(&lease),
                        lease.installation_ids(),
                        Some(devices.as_ref()),
                        None,
                    )
                    .await?;
                    lease.verify_owned().await
                },
            ),
        )
        .await
        .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")));
        lease.release().await;
        outcome
    })
    .await
}
