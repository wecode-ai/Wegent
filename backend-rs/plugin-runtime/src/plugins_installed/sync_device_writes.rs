// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Per-installation plugin sync preparation and acknowledgement persistence.
//!
//! Each independent plugin installation acquires its own Redis write lease and
//! commits in a short READ COMMITTED transaction so a contended or row-locked
//! installation never holds unrelated plugins' leases or shared account state.

use std::collections::HashMap;

use brz_mysql::{FromMysqlRow, MysqlIsolationLevel, MysqlResult, MysqlTransactionOptions};
use serde_json::Value;
use tokio::time::{Instant, timeout_at};

use crate::PluginState;

use super::super::catalog_reconcile::reconcile_installed_catalog_refs;
use super::super::plugin_sync_protocol::retry_plugin_receipt;
use super::super::record_sync_result::{SyncResult, record_device_sync_result_for_installs};
use super::super::write_coordination::{PluginWriteLease, coordination_error};
use super::DesiredInstalledKind;
use super::ensure_pending_for_installs;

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

fn parse_int(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|raw| raw.trim().parse().ok()))
}

/// Group installations that share a marketplace catalog identity so stale
/// duplicate rows still deduplicate atomically while unrelated plugins stay
/// isolated to independent write leases.
pub(super) fn group_preparation_installations(rows: Vec<DesiredInstalledKind>) -> Vec<Vec<i64>> {
    let mut groups: Vec<Vec<i64>> = Vec::new();
    let mut by_plugin_id: HashMap<i64, usize> = HashMap::new();
    let mut by_catalog_key: HashMap<(String, String), usize> = HashMap::new();

    for row in rows {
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

        let matched_by_id = plugin_id.and_then(|id| by_plugin_id.get(&id).copied());
        let matched_by_key = catalog_key
            .as_ref()
            .and_then(|key| by_catalog_key.get(key).copied());

        let target = match (matched_by_id, matched_by_key) {
            (Some(a), Some(b)) if a != b => {
                let (keep, merge) = if a < b { (a, b) } else { (b, a) };
                let moved = std::mem::take(&mut groups[merge]);
                groups[keep].extend(moved);
                for idx in by_plugin_id.values_mut() {
                    if *idx == merge {
                        *idx = keep;
                    }
                }
                for idx in by_catalog_key.values_mut() {
                    if *idx == merge {
                        *idx = keep;
                    }
                }
                keep
            }
            (Some(idx), _) | (_, Some(idx)) => idx,
            (None, None) => {
                groups.push(Vec::new());
                groups.len() - 1
            }
        };
        groups[target].push(row.id);
        if let Some(id) = plugin_id {
            by_plugin_id.insert(id, target);
        }
        if let Some(key) = catalog_key {
            by_catalog_key.insert(key, target);
        }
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
    // Pool waits share the budget too. No installation lease is held here;
    // uncertain first initialization retains its bootstrap fence until expiry.
    timeout_at(
        deadline,
        super::super::plugin_sync_protocol::ensure_sync_state(
            &state.mysql,
            state.redis.as_ref(),
            user_id,
        ),
    )
    .await
    .unwrap_or_else(|_| Err(coordination_error("plugin_write_busy")))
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
    let writes = groups.iter().map(|group| async move {
        if retry_busy {
            retry_plugin_receipt(deadline, || {
                prepare_installation_group(state, user_id, device_id, group, deadline)
            })
            .await
        } else {
            prepare_installation_group(state, user_id, device_id, group, deadline).await
        }
    });
    let mut pending_count = 0usize;
    let mut failure = None;
    for outcome in futures_util::future::join_all(writes).await {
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
    state: &PluginState,
    user_id: i64,
    device_id: &str,
    group_ids: &[i64],
    deadline: Instant,
) -> MysqlResult<usize> {
    let mut lease = PluginWriteLease::acquire_installed_until(
        &state.mysql,
        state.redis.as_ref(),
        user_id,
        Some(group_ids),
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
                    device_id,
                    Some(&lease),
                    lease.installation_ids(),
                )
                .await?;
                // Lock this installation's row before touching shared PluginSyncState.
                lease
                    .commit_plugin_revisions(&mut *session, revisions)
                    .await?;
                if repaired > 0 {
                    super::super::plugin_sync_protocol::touch_desired_state(&mut session, user_id)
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
    // The MySQL pool bounds transaction concurrency; lease waits own no pool
    // slot. Poll all receipts so a contended plugin cannot consume its peers'
    // shared budget. join_all also drains cleanup after individual failures.
    let writes = target_ids.iter().map(|&installed_id| async move {
        let outcome = retry_plugin_receipt(deadline, || {
            persist_installation_sync_result(state, user_id, result, installed_id, deadline)
        })
        .await;
        (installed_id, outcome)
    });
    let mut failure = None;
    for (installed_id, outcome) in futures_util::future::join_all(writes).await {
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
    state: &PluginState,
    user_id: i64,
    result: &SyncResult,
    installed_id: i64,
    deadline: Instant,
) -> MysqlResult<()> {
    // A complete ACK still commits one installation at a time. Other plugins
    // stay writable while this one waits for a foreground writer. Each retry
    // revalidates current state without replaying the executed device RPC.
    let mut lease = PluginWriteLease::acquire_installed_until(
        &state.mysql,
        state.redis.as_ref(),
        user_id,
        Some(&[installed_id]),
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
                record_device_sync_result_for_installs(
                    &mut session,
                    user_id,
                    result,
                    Some(&lease),
                    lease.installation_ids(),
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
}
