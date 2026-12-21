// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Identity-based reconciliation of plugin installation rows.

#![forbid(unsafe_code)]

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use std::collections::HashMap;
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_device_identity::DeviceIdentitySnapshot;

/// Row abstraction for `coalesce_plugin_device_rows`, letting the marketplace
/// and installed-plugin APIs share the source coalescing contract while each
/// keeps its own recorded column projection.
pub trait DeviceRow {
    fn user_id(&self) -> i64;
    fn device_id(&self) -> &str;
    fn installed_kind_id(&self) -> i64;
    fn last_sync_at(&self) -> NaiveDateTime;
    fn updated_at(&self) -> NaiveDateTime;
}

/// Source `app/services/device/runtime_route.py::_state_order`.
///
/// `datetime.min` is the source's fallback for null timestamps; the DB
/// columns are `NOT NULL`, so `NaiveDateTime` is always present.
fn state_order<R: DeviceRow>(row: &R, canonical_id: &str) -> (NaiveDateTime, NaiveDateTime, bool) {
    (
        row.last_sync_at(),
        row.updated_at(),
        row.device_id() == canonical_id,
    )
}

/// Source `app/services/plugin_device_identity.py::coalesce_plugin_device_rows`.
///
/// Returns `(installed_kind_id, canonical_id) -> selected_row` as an
/// insertion-ordered vector, mirroring the source's Python dict (which
/// preserves insertion order). Resolve persisted canonical keys independently
/// from external aliases in one account-scoped identity batch.
pub async fn coalesce_plugin_device_rows<M, R>(
    mysql: &M,
    rows: Vec<R>,
) -> MysqlResult<Vec<((i64, String), R)>>
where
    M: Mysql,
    R: DeviceRow + Clone,
{
    let mut query = mysql;
    coalesce_plugin_device_rows_on(&mut query, rows).await
}

/// `coalesce_plugin_device_rows` on a borrowed session handle.
pub async fn coalesce_plugin_device_rows_on<Q, R>(
    query: &mut Q,
    rows: Vec<R>,
) -> MysqlResult<Vec<((i64, String), R)>>
where
    Q: MysqlQuery,
    R: DeviceRow + Clone,
{
    let identities = rows
        .iter()
        .map(|row| (row.user_id(), row.device_id().to_owned()))
        .collect();
    let mut snapshot = DeviceIdentitySnapshot::load_on(query, identities).await?;
    Ok(coalesce_plugin_device_rows_resolved(
        rows,
        |user_id, device_id| snapshot.resolve_persisted(user_id, device_id),
    ))
}

/// Load the active device models used to reconcile a user-owned plugin installation.
pub async fn plugin_device_snapshot<Q: MysqlQuery>(
    query: &mut Q,
    user: i64,
) -> MysqlResult<DeviceIdentitySnapshot> {
    let sql = format!(
        "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds WHERE kinds.user_id = {user} AND kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active IS true"
    );
    let rows: Vec<wegent_device_identity::DeviceKindRow> = query.fetch_all(sql, ()).await?;
    Ok(DeviceIdentitySnapshot::from_devices_by_user(HashMap::from(
        [(user, rows)],
    )))
}

/// Select the newest canonical-device row without performing any I/O.
pub fn coalesce_plugin_device_rows_resolved<R, F>(
    rows: Vec<R>,
    mut resolve: F,
) -> Vec<((i64, String), R)>
where
    R: DeviceRow,
    F: FnMut(i64, &str) -> String,
{
    let mut selected: Vec<((i64, String), R)> = Vec::new();
    let mut seen: HashMap<(i64, String), usize> = HashMap::new();
    for row in rows {
        let canonical_id = resolve(row.user_id(), row.device_id());
        let key = (row.installed_kind_id(), canonical_id.clone());
        if let Some(&index) = seen.get(&key) {
            if state_order(&row, &canonical_id) > state_order(&selected[index].1, &canonical_id) {
                selected[index].1 = row;
            }
        } else {
            seen.insert(key.clone(), selected.len());
            selected.push((key, row));
        }
    }
    selected
}

/// Full `plugin_device_installations` row used by `reconcile_plugin_device_rows`
/// (`app/models/plugin_marketplace.py::PluginDeviceInstallation`). The aliases
/// mirror SQLAlchemy's mapped-column projection.
#[derive(Debug, Clone, FromMysqlRow)]
pub struct PluginDeviceInstallationRow {
    #[mysql(rename = "plugin_device_installations_id")]
    pub id: i64,
    #[mysql(rename = "plugin_device_installations_installed_kind_id")]
    pub installed_kind_id: i64,
    #[mysql(rename = "plugin_device_installations_user_id")]
    pub user_id: i64,
    #[mysql(rename = "plugin_device_installations_device_id")]
    pub device_id: String,
    #[mysql(rename = "plugin_device_installations_desired_release_id")]
    pub desired_release_id: i64,
    #[mysql(rename = "plugin_device_installations_actual_release_id")]
    pub actual_release_id: i64,
    #[mysql(rename = "plugin_device_installations_state")]
    pub state: String,
    #[mysql(rename = "plugin_device_installations_error_code")]
    pub error_code: String,
    #[mysql(rename = "plugin_device_installations_error_message")]
    pub error_message: String,
    #[mysql(rename = "plugin_device_installations_attempt_count")]
    pub attempt_count: i64,
    #[mysql(rename = "plugin_device_installations_last_sync_at")]
    pub last_sync_at: NaiveDateTime,
    #[mysql(rename = "plugin_device_installations_updated_at")]
    pub updated_at: NaiveDateTime,
}

impl DeviceRow for PluginDeviceInstallationRow {
    fn user_id(&self) -> i64 {
        self.user_id
    }

    fn device_id(&self) -> &str {
        &self.device_id
    }

    fn installed_kind_id(&self) -> i64 {
        self.installed_kind_id
    }

    fn last_sync_at(&self) -> NaiveDateTime {
        self.last_sync_at
    }

    fn updated_at(&self) -> NaiveDateTime {
        self.updated_at
    }
}

/// `reconcile_plugin_device_rows` needs the primary key to delete superseded
/// alias rows and to update the retained rows' canonical `device_id`.
pub trait ReconcileRow: DeviceRow {
    fn id(&self) -> i64;
}

impl ReconcileRow for PluginDeviceInstallationRow {
    fn id(&self) -> i64 {
        self.id
    }
}

/// `db.query(PluginDeviceInstallation).filter(user_id=...).all()`: every
/// mapped column with its SQLAlchemy alias. The source does not lock these
/// rows; `reconcile_plugin_device_rows` serializes writers with the account
/// lease instead.
const RECONCILE_SELECT_QUERY: &str = "SELECT plugin_device_installations.id AS plugin_device_installations_id, \
     plugin_device_installations.installed_kind_id AS plugin_device_installations_installed_kind_id, \
     plugin_device_installations.user_id AS plugin_device_installations_user_id, \
     plugin_device_installations.device_id AS plugin_device_installations_device_id, \
     plugin_device_installations.desired_release_id AS plugin_device_installations_desired_release_id, \
     plugin_device_installations.actual_release_id AS plugin_device_installations_actual_release_id, \
     plugin_device_installations.state AS plugin_device_installations_state, \
     plugin_device_installations.error_code AS plugin_device_installations_error_code, \
     plugin_device_installations.error_message AS plugin_device_installations_error_message, \
     plugin_device_installations.attempt_count AS plugin_device_installations_attempt_count, \
     plugin_device_installations.last_sync_at AS plugin_device_installations_last_sync_at, \
     plugin_device_installations.updated_at AS plugin_device_installations_updated_at \
     FROM plugin_device_installations \
     WHERE plugin_device_installations.user_id = ?";

/// `db.query(PluginDeviceInstallation).filter(user_id=...).all()` as one text
/// `COM_QUERY`: the source's PyMySQL driver inlines the integer predicate
/// instead of binding it, so the statement carries no placeholder that would
/// route the driver to `COM_STMT_PREPARE`.
fn reconcile_select_statement(user_id: i64) -> String {
    RECONCILE_SELECT_QUERY.replacen('?', &user_id.to_string(), 1)
}

/// A named installation lookup row (`installed_write_name`).
#[derive(FromMysqlRow)]
struct InstalledName {
    #[mysql(rename = "kinds_name")]
    name: String,
}

/// Source `plugin_write_identity.installed_write_name`: one installation's
/// write-lock name by its exact identity (`SELECT kinds.name`). Inlined text to
/// stay on the recorded `COM_QUERY` path.
async fn read_installed_name<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    id: i64,
) -> MysqlResult<String> {
    let statement = format!(
        "SELECT kinds.name AS kinds_name FROM kinds WHERE kinds.id = {id} AND \
         kinds.user_id = {user_id} AND kinds.kind = 'InstalledPlugin' AND \
         kinds.namespace = 'default'"
    );
    let row: Option<InstalledName> = query.fetch_optional(statement, ()).await?;
    row.map(|row| row.name)
        .ok_or_else(|| brz_mysql::MysqlError::InvalidQuery {
            reason: "installed_plugin_not_found".to_string(),
        })
}

/// SQLAlchemy's `PluginDeviceInstallation.installed_kind_id.in_(ids)` text.
///
/// A non-empty list inlines the integers (the source driver's client-side
/// substitution renders them without placeholders), so the statement stays on
/// the recorded `COM_QUERY` path. The empty list keeps SQLAlchemy's always-false
/// guard instead of omitting the predicate.
pub fn inline_installed_kind_filter(ids: &[i64]) -> String {
    if ids.is_empty() {
        return "plugin_device_installations.installed_kind_id IN (NULL) AND (1 != 1)".to_string();
    }
    let list = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    format!("plugin_device_installations.installed_kind_id IN ({list})")
}

/// `db.delete(row)`: SQLAlchemy deletes by primary key.
const DELETE_ROW_QUERY: &str =
    "DELETE FROM plugin_device_installations WHERE plugin_device_installations.id = ?";

/// `row.device_id = canonical_id`: the flush of the rewritten canonical alias.
const UPDATE_DEVICE_ID_QUERY: &str =
    "UPDATE plugin_device_installations SET device_id=? WHERE plugin_device_installations.id = ?";

/// Source `app/services/plugin_device_identity.py::reconcile_plugin_device_rows`.
///
/// Converges legacy alias rows within the caller's write transaction. It reads
/// the user's rows, coalesces them to one row per
/// `(installed_kind_id, canonical device)`, deletes the superseded alias rows,
/// then rewrites each retained row's `device_id` to its canonical id. Identity
/// reads go through the pooled handle (`mysql`) because
/// `coalesce_plugin_device_rows` resolves `plugin_device_id` per unique
/// `(user_id, device_id)` pair, exactly like the source.
///
/// Returns the retained rows in primary-key load order. The source session's
/// identity map keeps exactly these rows in that order, and a later
/// `db.commit()` flush (e.g. `ensure_pending_for_device`'s pending UPDATEs)
/// emits its UPDATE statements in this order, not in the caller's iteration
/// order.
pub async fn reconcile_plugin_device_rows<T, M, R>(
    mut transaction: &mut T,
    mysql: &M,
    user_id: i64,
) -> MysqlResult<Vec<R>>
where
    T: MysqlTransaction,
    M: Mysql,
    R: ReconcileRow + Clone + FromMysqlRow + Send,
{
    let rows: Vec<R> = transaction
        .fetch_all(reconcile_select_statement(user_id), ())
        .await?;
    let selected = coalesce_plugin_device_rows(mysql, rows.clone()).await?;
    converge_plugin_device_rows(&mut transaction, rows, &selected, None).await
}

/// `reconcile_plugin_device_rows` on one borrowed session handle.
///
/// The source resolves and rewrites the rows inside one request session;
/// callers that already own that session's transaction pass it here
/// so the identity reads stay on the pinned connection.
pub trait LeaseCheck: Sync {
    fn check<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = MysqlResult<()>> + Send + 'a>>;

    /// Verify one named plugin-write lease key with the source's redis `GET`
    /// compare. The source's inner `acquire_plugin_write_locks(scopes)` re-checks
    /// each already-held scope key between the two reconcile reads; handles that
    /// carry no redis lease keep the default no-op.
    fn verify_named<'a>(
        &'a self,
        _name: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = MysqlResult<()>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }
}

/// Source `acquire_plugin_write_locks(scopes)` reentrant re-check when the
/// caller already holds every scope's lease: it reads each installation's name,
/// makes one redis `GET` compare per already-held scope name, checks the whole
/// lease group, then re-reads the names. An empty scope set returns before any
/// check, matching `if not targets: return`.
///
/// `reconcile_plugin_device_rows_for_installs_on` uses this between its two row
/// reads; `record_device_sync_result_for_installs` uses it before that
/// reconciliation, so both source acquisition points stay distinct.
pub async fn verify_install_scopes<Q: MysqlQuery>(
    query: &mut Q,
    user_id: i64,
    guard: &dyn LeaseCheck,
    ids: &[i64],
) -> MysqlResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut names: Vec<String> = Vec::with_capacity(ids.len());
    for id in ids {
        names.push(read_installed_name(query, user_id, *id).await?);
    }
    let mut targets = names.clone();
    targets.sort();
    targets.dedup();
    for name in &targets {
        guard.verify_named(name).await?;
    }
    guard.check().await?;
    // Source re-reads each installation's name and requires it unchanged; a
    // rename committed while the lease was busy is a write conflict.
    for (id, expected) in ids.iter().zip(names.iter()) {
        let current = read_installed_name(query, user_id, *id).await?;
        if current != *expected {
            return Err(brz_mysql::MysqlError::InvalidQuery {
                reason: "plugin_write_conflict".to_string(),
            });
        }
    }
    Ok(())
}

pub async fn reconcile_plugin_device_rows_for_installs_on<Q, R>(
    query: &mut Q,
    user_id: i64,
    guard: Option<&dyn LeaseCheck>,
    installed_ids: Option<&[i64]>,
) -> MysqlResult<Vec<R>>
where
    Q: MysqlQuery,
    R: ReconcileRow + Clone + FromMysqlRow + Send,
{
    reconcile_plugin_device_rows_for_installs_with_snapshot_on(
        query,
        user_id,
        guard,
        installed_ids,
        None,
    )
    .await
}

/// Reconcile installation alias rows using a preloaded device identity snapshot
/// when available so per-installation fan-outs avoid repeated device scans.
pub async fn reconcile_plugin_device_rows_for_installs_with_snapshot_on<Q, R>(
    query: &mut Q,
    user_id: i64,
    guard: Option<&dyn LeaseCheck>,
    installed_ids: Option<&[i64]>,
    devices: Option<&DeviceIdentitySnapshot>,
) -> MysqlResult<Vec<R>>
where
    Q: MysqlQuery,
    R: ReconcileRow + Clone + FromMysqlRow + Send,
{
    // Source `reconcile_plugin_device_rows` runs two reads: query (A) restricts
    // to the requested installations, then the scopes are collected from those
    // rows, and query (B) re-reads the same base filtered by
    // `installed_kind_id.in_(scopes)` with `populate_existing()`. Both keep the
    // source's inlined literal form, so they stay on the recorded `COM_QUERY`
    // path instead of a prepared statement.
    let base = reconcile_select_statement(user_id);
    let a_statement = match installed_ids {
        Some(ids) => format!("{base} AND {}", inline_installed_kind_filter(ids)),
        None => base.clone(),
    };
    let a_rows: Vec<R> = query.fetch_all(&a_statement, ()).await?;
    let mut scopes: Vec<i64> = a_rows.iter().map(DeviceRow::installed_kind_id).collect();
    scopes.sort_unstable();
    scopes.dedup();
    // Source inner `acquire_plugin_write_locks(scopes)` between (A) and (B): an
    // early return when the scopes are empty (so an empty (A) emits nothing
    // here), otherwise the reentrant scope re-verification.
    if let Some(guard) = guard {
        verify_install_scopes(query, user_id, guard, &scopes).await?;
    }
    let b_statement = format!(
        "{a_statement} AND {}",
        inline_installed_kind_filter(&scopes)
    );
    let rows: Vec<R> = query.fetch_all(&b_statement, ()).await?;
    let owned_snapshot;
    let devices = if devices.is_none() && matches!(installed_ids, Some([_])) && !rows.is_empty() {
        owned_snapshot = plugin_device_snapshot(query, user_id).await?;
        Some(&owned_snapshot)
    } else {
        devices
    };
    let selected = match devices {
        Some(snapshot) => coalesce_plugin_device_rows_resolved(rows.clone(), |owner, id| {
            snapshot.resolve_persisted_shared(owner, id)
        }),
        None => coalesce_plugin_device_rows_on(query, rows.clone()).await?,
    };
    converge_plugin_device_rows(query, rows, &selected, guard).await
}

/// Delete the superseded alias rows and rewrite each retained row's
/// `device_id`, then return the retained rows in primary-key load order.
async fn converge_plugin_device_rows<Q, R>(
    query: &mut Q,
    rows: Vec<R>,
    selected: &[((i64, String), R)],
    guard: Option<&dyn LeaseCheck>,
) -> MysqlResult<Vec<R>>
where
    Q: MysqlQuery,
    R: ReconcileRow + Clone + Send,
{
    let retained: std::collections::HashSet<i64> =
        selected.iter().map(|(_, row)| row.id()).collect();
    // First flush boundary: the alias DELETE batch.
    if let Some(guard) = guard
        && rows.iter().any(|row| !retained.contains(&row.id()))
    {
        guard.check().await?;
    }
    for row in &rows {
        if !retained.contains(&row.id()) {
            query.execute(DELETE_ROW_QUERY, (row.id(),)).await?;
        }
    }
    // Second flush boundary: the canonical `device_id` assignment, which marks
    // every selected row dirty even when the value does not change.
    if let Some(guard) = guard
        && !selected.is_empty()
    {
        guard.check().await?;
    }
    for ((_, canonical_id), row) in selected {
        if row.device_id() != canonical_id {
            query
                .execute(UPDATE_DEVICE_ID_QUERY, (canonical_id.as_str(), row.id()))
                .await?;
        }
    }
    // Identity-map order after the deletes and rewrites: the retained rows in
    // primary-key load order.
    Ok(rows
        .into_iter()
        .filter(|row| retained.contains(&row.id()))
        .collect())
}

#[cfg(test)]
mod tests;
