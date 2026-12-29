// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/services/device/plugin_removal_sync.py::pending_removal_devices`.
//!
//! A heartbeat replays the persisted uninstall intents for this device: the
//! scan joins inactive `InstalledPlugin` kinds with their device rows and
//! keeps the rows whose retry is due. Source schedules the drain with
//! `_schedule_background_task`, after the heartbeat has been persisted.

use brz_mysql::{Mysql, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;
use std::collections::BTreeSet;

use crate::PluginState;
use crate::device_identity::{DeviceKindRow, DeviceType, KINDS_DEVICE_QUERY, resolve_device_alias};
use crate::plugin_account_auth::route::identity_from_row;

/// `RETRY_INTERVAL_SECONDS`.
const RETRY_INTERVAL_SECONDS: i64 = 60;
/// `MAX_RETRY_INTERVAL_SECONDS`.
const MAX_RETRY_INTERVAL_SECONDS: i64 = 3600;

/// `pending_removal_devices`' joined scan: inactive installs whose device row
/// is uninstalling or past the retry cutoff.
const PENDING_REMOVALS_QUERY: &str = "SELECT plugin_device_installations.id AS plugin_device_installations_id, plugin_device_installations.installed_kind_id AS plugin_device_installations_installed_kind_id, plugin_device_installations.user_id AS plugin_device_installations_user_id, plugin_device_installations.device_id AS plugin_device_installations_device_id, plugin_device_installations.desired_release_id AS plugin_device_installations_desired_release_id, plugin_device_installations.actual_release_id AS plugin_device_installations_actual_release_id, plugin_device_installations.state AS plugin_device_installations_state, plugin_device_installations.error_code AS plugin_device_installations_error_code, plugin_device_installations.error_message AS plugin_device_installations_error_message, plugin_device_installations.attempt_count AS plugin_device_installations_attempt_count, plugin_device_installations.last_sync_at AS plugin_device_installations_last_sync_at, plugin_device_installations.updated_at AS plugin_device_installations_updated_at FROM plugin_device_installations INNER JOIN kinds ON kinds.id = plugin_device_installations.installed_kind_id WHERE plugin_device_installations.user_id = ? AND kinds.user_id = ? AND kinds.namespace = 'default' AND kinds.kind = 'InstalledPlugin' AND kinds.is_active IS false AND (plugin_device_installations.state = 'uninstalling' OR plugin_device_installations.last_sync_at < ?)";

/// Check whether this device has a persisted removal ready to reconcile.
pub async fn has_pending_removals(state: &PluginState, user_id: i64, device_id: &str) -> bool {
    match pending_removals_for_device(&state.mysql, user_id, device_id).await {
        Ok(pending) => pending,
        Err(error) => {
            tracing::warn!(%error, user_id, "pending plugin removal lookup failed");
            false
        }
    }
}

pub(super) async fn pending_removals_for_device(
    mysql: &impl Mysql,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<bool> {
    let due_devices: BTreeSet<_> = due(mysql, user_id, false)
        .await?
        .into_iter()
        .map(|(target, _)| target)
        .collect();
    if due_devices.is_empty() {
        return Ok(false);
    }
    let devices: Vec<DeviceKindRow> = mysql.fetch_all(KINDS_DEVICE_QUERY, (user_id,)).await?;
    let target = plugin_device_id(&devices, device_id);
    Ok(due_devices
        .iter()
        .any(|device_id| plugin_device_id(&devices, device_id) == target))
}

pub(super) async fn due(
    mysql: &impl Mysql,
    user_id: i64,
    account: bool,
) -> MysqlResult<Vec<(String, i64)>> {
    let now = if account {
        scan_time("plugins.removal.scan").await?
    } else {
        chrono::Local::now().naive_local()
    };
    let cutoff = now - chrono::Duration::seconds(RETRY_INTERVAL_SECONDS);
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(PENDING_REMOVALS_QUERY, (user_id, user_id, cutoff))
        .await?;
    let now = if account {
        scan_time("plugins.removal.due").await?
    } else {
        now
    };
    rows.iter()
        .filter(|row| removal_retry_due(row, now))
        .map(|row| {
            Ok((
                row.get_required("plugin_device_installations_device_id")?,
                row.get_required("plugin_device_installations_installed_kind_id")?,
            ))
        })
        .collect()
}

async fn scan_time(_site: &'static str) -> MysqlResult<NaiveDateTime> {
    Ok(chrono::Local::now().naive_local())
}

fn plugin_device_id(devices: &[DeviceKindRow], device_id: &str) -> String {
    let submitted = device_id.trim();
    let Some(identity) = resolve_device_alias(devices, submitted).and_then(identity_from_row)
    else {
        return submitted.to_owned();
    };
    match identity.device_type {
        DeviceType::App => identity.runtime_device_id,
        _ => identity.logical_device_id,
    }
}

/// `removal_retry_due`: an uninstalling row is due immediately, a failed one
/// waits for its bounded exponential backoff.
fn removal_retry_due(row: &MysqlRow, now: NaiveDateTime) -> bool {
    let Ok(Some(state)) = row.get::<String>("plugin_device_installations_state") else {
        return false;
    };
    if state == "uninstalling" {
        return true;
    }
    let Ok(Some(last_sync_at)) =
        row.get::<NaiveDateTime>("plugin_device_installations_last_sync_at")
    else {
        return false;
    };
    let attempt = row
        .get::<i64>("plugin_device_installations_attempt_count")
        .ok()
        .flatten()
        .unwrap_or(0);
    let exponent = (attempt - 1).clamp(0, 6);
    let interval =
        (RETRY_INTERVAL_SECONDS * 2_i64.pow(exponent as u32)).min(MAX_RETRY_INTERVAL_SECONDS);
    last_sync_at <= now - chrono::Duration::seconds(interval)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_retry_window_doubles_up_to_the_cap() {
        assert_eq!(
            (RETRY_INTERVAL_SECONDS * 2_i64.pow(6)).min(MAX_RETRY_INTERVAL_SECONDS),
            MAX_RETRY_INTERVAL_SECONDS
        );
        assert_eq!(
            (RETRY_INTERVAL_SECONDS * 2_i64.pow(0)).min(MAX_RETRY_INTERVAL_SECONDS),
            60
        );
    }
}
