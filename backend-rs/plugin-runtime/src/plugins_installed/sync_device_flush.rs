// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The desired-install pending flush used by the device capability sync.

use super::*;

/// One deferred write collected during `ensure_pending_for_device`'s iteration
/// and emitted at the source's `db.commit()` flush.
#[derive(Default)]
pub(super) struct PendingFlush {
    /// `autoflush=False`: the guard runs once for the session's flush, which
    /// happens whenever a row was assigned (even to an equal value) or a row
    /// was added, regardless of whether any SQL is emitted.
    pub(super) assigned: bool,
    /// `db.add(...)` INSERTs in iteration order; SQLAlchemy's unit of work
    /// processes one mapper's INSERTs before its UPDATEs.
    pub(super) inserts: Vec<DesiredInsert>,
    /// Dirty-column UPDATEs keyed by the identity-map row index.
    pub(super) updates: Vec<(usize, Vec<String>)>,
}

/// One `db.add(PluginDeviceInstallation(...))` pending INSERT.
pub(super) struct DesiredInsert {
    pub(super) installed_kind_id: i64,
    pub(super) user_id: i64,
    pub(super) device_id: String,
    pub(super) release_id: i64,
}

/// `(last_sync_at, updated_at)` for a newly materialized pending row.
///
/// Source `_ensure_desired_install_pending` adds
/// `PluginDeviceInstallation(..., state="pending")` without setting a sync
/// timestamp, so SQLAlchemy applies the column defaults
/// (`app/models/plugin_marketplace.py`): `last_sync_at` uses `EPOCH_TIME`
/// ("epoch means never synced") while `updated_at` uses `datetime.now`.
pub(super) fn pending_row_times(
    now: chrono::NaiveDateTime,
) -> (chrono::NaiveDateTime, chrono::NaiveDateTime) {
    (EPOCH, now)
}

impl PendingFlush {
    // SQLAlchemy orders persistent rows by primary key, independent of SELECT order.
    pub(super) fn order_updates(&mut self, rows: &[PluginDeviceInstallationRow]) {
        self.updates.sort_by_key(|(index, _)| rows[*index].id);
    }

    /// Run the source's flush boundary: guard first (when the session is
    /// dirty), then emit the recorded INSERT/UPDATE statements.
    pub(super) async fn flush_with_guard<Q>(
        &mut self,
        session: &mut Q,
        identity_map: &[PluginDeviceInstallationRow],
        guard: Option<&dyn wegent_plugin_store::LeaseCheck>,
    ) -> MysqlResult<()>
    where
        Q: MysqlExecutor,
    {
        if let Some(guard) = guard
            && self.assigned
        {
            guard.check().await?;
        }
        self.emit(session, identity_map).await
    }

    pub(super) async fn emit<Q>(
        &mut self,
        session: &mut Q,
        identity_map: &[PluginDeviceInstallationRow],
    ) -> MysqlResult<()>
    where
        Q: MysqlExecutor,
    {
        self.order_updates(identity_map);
        for insert in &self.inserts {
            let now = Local::now();
            let (last_sync_at, updated_at) = pending_row_times(now.naive_local());
            let device = super::super::sql_text::quote(&insert.device_id);
            let installed = insert.installed_kind_id;
            let user = insert.user_id;
            let release = insert.release_id;
            let last = timestamp_literal(last_sync_at);
            let updated = timestamp_literal(updated_at);
            let columns = INSERT_INSTALLATION_QUERY
                .split_once("VALUES")
                .expect("installation insert has a VALUES clause")
                .0;
            session.execute(format!("{columns}VALUES ({installed}, {user}, {device}, {release}, 0, 'pending', '', '', 0, {last}, {updated})"), ()).await?;
        }
        for (index, assigns) in &self.updates {
            let row = &identity_map[*index];
            let now = Local::now();
            session
                .execute(pending_update(assigns, now.naive_local(), row.id), ())
                .await?;
        }
        Ok(())
    }
}

/// Render the ORM flush with a fresh timestamp for each updated installation.
pub(super) fn pending_update(assigns: &[String], now: chrono::NaiveDateTime, id: i64) -> String {
    let timestamp = timestamp_literal(now);
    format!(
        "UPDATE plugin_device_installations SET {}, updated_at={timestamp} WHERE plugin_device_installations.id = {id}",
        assigns.join(", ")
    )
}

fn timestamp_literal(value: chrono::NaiveDateTime) -> String {
    let format = if value.and_utc().timestamp_subsec_micros() == 0 {
        "'%Y-%m-%d %H:%M:%S'"
    } else {
        "'%Y-%m-%d %H:%M:%S%.6f'"
    };
    value.format(format).to_string()
}
