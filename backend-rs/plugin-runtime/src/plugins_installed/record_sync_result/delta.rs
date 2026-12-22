// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Marketplace device receipts for delta and replacement dispatches. Scope ownership before
//! waiting on Redis, then lock the installation before the account state.

use super::{SyncResult, record_versioned_result};
use crate::{
    PluginState,
    plugins_installed::{
        plugin_sync_protocol::{
            WRITE_BUDGET, lock_plugin_sync_state, payload_plugin_ids, retry_plugin_receipt,
        },
        write_coordination::{PluginWriteLease, coordination_error, installed_write_name},
    },
};
use brz_mysql::{MysqlIsolationLevel, MysqlResult, MysqlTransaction, MysqlTransactionOptions};
use tokio::{sync::OnceCell, time::Instant};
use wegent_plugin_store::PluginDeviceInstallationRow;

pub(in crate::plugins_installed) async fn record(
    state: &PluginState,
    user: i64,
    id: i64,
    result: &SyncResult,
) -> MysqlResult<()> {
    record_one(state, user, Receipt::Delta(id), result).await
}

/// A replacement covers every account installation, including removals.
/// Serialize independent transactions in installation order, releasing each
/// lease before attempting the next.
pub(in crate::plugins_installed) async fn record_replacement(
    state: &PluginState,
    user: i64,
    result: &SyncResult,
) -> MysqlResult<()> {
    // SQLAlchemy starts the first receipt transaction on the owner scan.
    // Preserve its captured scope across write retries and per-item commits.
    let ids = OnceCell::new();
    record_one(state, user, Receipt::First(&ids), result).await?;
    if let Some(ids) = ids.get() {
        for &id in ids.iter().skip(1) {
            record_one(state, user, Receipt::Next(id), result).await?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Receipt<'a> {
    Delta(i64),
    First(&'a OnceCell<Vec<i64>>),
    Next(i64),
}

impl Receipt<'_> {
    async fn target(
        self,
        tx: &mut impl MysqlTransaction,
        user: i64,
        payload: &serde_json::Value,
    ) -> MysqlResult<Option<i64>> {
        match self {
            Self::Delta(id) => {
                let owned: Vec<(i64,)> = tx.fetch_all(owned_scope(user), ()).await?;
                Ok(
                    (owned.contains(&(id,)) && payload_plugin_ids(payload).contains(&id))
                        .then_some(id),
                )
            }
            Self::First(scope) => {
                let ids = scope
                    .get_or_try_init(|| async {
                        let rows: Vec<(i64,)> = tx.fetch_all(owned_scope(user), ()).await?;
                        let mut ids: Vec<_> = rows.into_iter().map(|(id,)| id).collect();
                        ids.sort_unstable();
                        ids.dedup();
                        MysqlResult::Ok(ids)
                    })
                    .await?;
                Ok(ids.first().copied())
            }
            Self::Next(id) => Ok(Some(id)),
        }
    }
}

fn owned_scope(user: i64) -> String {
    format!(
        "SELECT kinds.id AS kinds_id FROM kinds WHERE kinds.user_id = {user} AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default'"
    )
}

async fn record_one(
    state: &PluginState,
    user: i64,
    receipt: Receipt<'_>,
    result: &SyncResult,
) -> MysqlResult<()> {
    let Some(payload) = result.desired_plugin_snapshot.as_ref() else {
        return Ok(());
    };
    let deadline = Instant::now() + WRITE_BUDGET;
    retry_plugin_receipt(deadline, || async {
        let mut acquired = None;
        let options = MysqlTransactionOptions::default()
            .with_isolation_level(MysqlIsolationLevel::ReadCommitted);
        let outcome = state
            .mysql
            .with_transaction_options(options, async |tx| {
                // Recheck ownership on every retry in the same read-committed
                // transaction that resolves and locks the installation.
                let Some(id) = receipt.target(tx, user, payload).await? else {
                    return Ok(());
                };
                let (names, ids) = tokio::time::timeout_at(
                    deadline,
                    crate::plugins_installed::write_coordination::installation_scope(
                        tx,
                        user,
                        Some(&[id]),
                    ),
                )
                .await
                .map_err(|_| coordination_error("plugin_write_busy"))??;
                if !ids.contains(&id) {
                    return Ok(());
                }
                let lease = &*acquired.insert(
                    PluginWriteLease::acquire_receipt_names_until(
                        state.redis.as_ref(),
                        user,
                        names,
                        deadline,
                    )
                    .await?
                    .for_installations(ids),
                );
                let revisions = lease.read_plugin_revisions(tx).await?;
                lease.verify_owned().await?;
                let name = installed_write_name(tx, user, id).await?;
                let [revision] = revisions.as_slice() else {
                    return Err(coordination_error("plugin_write_conflict"));
                };
                if !lease.owns_name(&name) {
                    return Err(coordination_error("plugin_write_conflict"));
                }
                let locked: Option<(i64,)> =
                    tx.fetch_optional(lock_installation(user, id), ()).await?;
                if locked != Some((id,)) {
                    return Err(coordination_error("plugin_write_conflict"));
                }
                let mut session = &mut *tx;
                let version = lock_plugin_sync_state(&mut session, user)
                    .await?
                    .version()?;
                wegent_plugin_store::reconcile_plugin_device_rows_for_installs_on::<
                    _,
                    PluginDeviceInstallationRow,
                >(&mut session, user, Some(lease), Some(&[id]))
                .await?;
                let device = result
                    .device_binding
                    .as_ref()
                    .map_or(result.device_id.as_str(), |b| b.canonical_id());
                if !matches!(receipt, Receipt::Delta(_)) {
                    super::legacy::record(
                        &mut session,
                        user,
                        device,
                        result,
                        Some(lease),
                        Some(&[id]),
                        None,
                        None,
                    )
                    .await?;
                } else {
                    record_versioned_result(
                        &mut session,
                        user,
                        device,
                        result,
                        payload,
                        Some(lease),
                        Some(&[id]),
                        None,
                        version,
                        None,
                        true,
                    )
                    .await?;
                }
                lease.commit_plugin_revision(tx, revision).await
            })
            .await;
        if let Some(lease) = acquired {
            lease.release().await;
        }
        outcome
    })
    .await
}

fn lock_installation(user: i64, id: i64) -> String {
    format!(
        "SELECT kinds.id AS kinds_id FROM kinds WHERE kinds.id IN ({id}) AND \
         kinds.user_id = {user} AND kinds.kind = 'InstalledPlugin' AND \
         kinds.namespace = 'default' ORDER BY kinds.id FOR UPDATE"
    )
}

#[tokio::test]
async fn first_replacement_captures_owned_ids_once_and_rechecks_each_id_in_its_transaction() {
    use crate::plugins_installed::write_coordination::installation_scope;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    let fixture = MysqlRows::start_results(|sql| {
        let column = |id| vec![("kinds_id", Cell::I64(id))];
        let values = if sql == owned_scope(7) {
            vec![column(8), column(2), column(8)]
        } else {
            assert!(sql.contains("kinds.id IN ("));
            Vec::new()
        };
        (column(0), values)
    })
    .await;
    let ids = OnceCell::new();
    let snapshot = serde_json::json!({"mode":"replace","plugins":[]});
    for (scope, id) in [
        (Receipt::First(&ids), 2),
        (Receipt::First(&ids), 2),
        (Receipt::Next(8), 8),
    ] {
        fixture
            .mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |tx| {
                    assert_eq!(scope.target(tx, 7, &snapshot).await?, Some(id));
                    let (_, owned) = installation_scope(tx, 7, Some(&[id])).await?;
                    assert!(owned.is_empty());
                    Ok(())
                },
            )
            .await
            .unwrap();
    }
    assert_eq!(ids.get().unwrap(), &[2, 8]);
    let reads = fixture.queries();
    assert_eq!(reads.len(), 4);
    assert_eq!(reads[0], owned_scope(7));
    for (sql, id) in reads[1..].iter().zip([2, 2, 8]) {
        assert!(sql.ends_with(&format!("AND kinds.id IN ({id})")));
    }
}
