// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Device convergence after a legacy account install has committed.

#[path = "marketplace_legacy_background.rs"]
mod background;

use brz_http_server::HttpResponse;
use brz_mysql::MysqlResult;
use serde_json::{Value, json};
use wegent_devices::devices::list_devices_with_presence;
use wegent_plugin_store::{
    PluginDeviceInstallationRow, coalesce_plugin_device_rows_resolved, plugin_device_snapshot,
};

use crate::PluginState;
use crate::http_compat::FastApiError;
use crate::plugins_installed::{
    list::enrich_after_install,
    marketplace_broadcast::{dispatch, record_delivery, sync_one_plugin},
    online_route::Destination,
    plugin_sync_protocol::{lock_plugin_sync_state, plugin_snapshot_watermark},
    record_sync_result::SyncResult,
    sync_device::{DESIRED_STATE_SYNC_ATTEMPTS, prepare_installation_on_devices},
    write_coordination::{coordination_error, plugin_write_error_code},
};
use crate::plugins_marketplace::db::{DEVICE_COLUMNS, InstalledKindRow, KIND_COLUMNS};

pub(in crate::plugins_installed) async fn finish(
    state: &PluginState,
    user: i64,
    plugin: Value,
    device_id: Option<String>,
) -> Result<HttpResponse<Value>, FastApiError> {
    let label = &plugin["metadata"]["labels"]["id"];
    let installed_id = label
        .as_i64()
        .or_else(|| label.as_str()?.parse().ok())
        .ok_or_else(FastApiError::unhandled)?;
    let release_id = plugin["spec"]["releaseId"].as_i64();
    // Legacy Kind installations require a direct acknowledgment from the target.
    let sync = if let Some(device) = device_id.as_deref()
        && plugin["spec"]["source"]["providerKey"] == "wegent-marketplace"
    {
        match dispatch(state, user, installed_id, device, Destination::Current).await {
            Ok(reply) => {
                let result = confirmed(reply.as_ref(), installed_id)?;
                let receipt =
                    record_delivery(state, user, installed_id, Destination::Current, result).await;
                receipt_response(result, receipt)?
            }
            Err(error) => match error.detail_message() {
                Some(
                    code @ ("plugin_write_busy"
                    | "plugin_write_unavailable"
                    | "plugin_write_lease_lost"
                    | "plugin_write_conflict"),
                ) => deferred(Some(device), code, "snapshot"),
                _ => return Err(error),
            },
        }
    } else {
        sync_current_after_commit(
            state,
            user,
            installed_id,
            release_id,
            device_id.as_deref(),
            false,
            false,
        )
        .await?
    };
    let mut plugin = plugin;
    enrich_after_install(
        &state.mysql,
        user,
        installed_id,
        &mut plugin,
        device_id.as_deref(),
    )
    .await
    .map_err(super::super::map_install_error)?;
    let response = HttpResponse::new(json!({"plugin": plugin, "sync": sync}));
    background::schedule(state, user, installed_id, device_id);
    Ok(response)
}

// The account write has committed. Only the requested item can confirm delivery.
fn confirmed(reply: Option<&SyncResult>, id: i64) -> Result<&SyncResult, FastApiError> {
    let key = id.to_string();
    let item = reply.and_then(|r| {
        r.plugins
            .iter()
            .find(|p| p.id.as_i64() == Some(id) || p.id.as_str() == Some(&key))
    });
    if let (Some(result), Some(item)) = (reply, item)
        && matches!(item.status.as_str(), Some("synced" | "source_preserved"))
    {
        return Ok(result);
    }
    let detail = item
        .and_then(|item| {
            let error = item.error.as_str()?.trim();
            if error.is_empty() {
                return None;
            }
            let name = item
                .name
                .as_str()
                .filter(|n| !n.is_empty())
                .unwrap_or(&key)
                .trim();
            let location = item
                .stage
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|stage| format!(" during {stage}"))
                .unwrap_or_default();
            Some(format!("Plugin {name} failed{location}: {error}"))
        })
        .unwrap_or_else(|| format!("InstalledPlugin was not acknowledged by the device: {id}"));
    Err(FastApiError::detail(
        brz_http_server::StatusCode::BAD_GATEWAY,
        detail,
    ))
}

fn receipt_response(result: &SyncResult, receipt: MysqlResult<()>) -> Result<Value, FastApiError> {
    match receipt {
        Ok(()) => Ok(result.response("merge")),
        Err(error) => match plugin_write_error_code(&error) {
            Some(code) => Ok(with_deferred(
                result.response("merge"),
                Some(&result.device_id),
                code,
                "plugin_ack",
            )),
            None => Err(crate::plugins_installed::write_coordination::http_error(
                error,
            )),
        },
    }
}

pub(in crate::plugins_installed) async fn after_update(
    state: &PluginState,
    user: i64,
    id: i64,
    mut plugin: Value,
    device: Option<String>,
    reset: bool,
    force: bool,
) -> Result<Value, FastApiError> {
    let release = plugin["spec"]["releaseId"].as_i64();
    sync_current_after_commit(state, user, id, release, device.as_deref(), reset, force).await?;
    enrich_after_install(&state.mysql, user, id, &mut plugin, device.as_deref())
        .await
        .map_err(super::super::map_install_error)?;
    background::schedule(state, user, id, device);
    Ok(plugin)
}

async fn sync_current_after_commit(
    state: &PluginState,
    user: i64,
    installed_id: i64,
    release_id: Option<i64>,
    device_id: Option<&str>,
    reset: bool,
    force: bool,
) -> Result<Value, FastApiError> {
    if let Some(release_id) = release_id
        && let Err(error) = prepare_devices(state, user, installed_id, release_id, reset).await
    {
        if let Some(code) = plugin_write_error_code(&error) {
            return Ok(deferred(device_id, code, "prepare"));
        }
        return Err(super::super::map_install_error(error));
    }
    let Some(device) = device_id.filter(|device| !device.is_empty()) else {
        return Ok(Value::Null);
    };
    match needs_install(state, user, installed_id, device).await {
        Ok(false) if !force => return Ok(Value::Null),
        Ok(_) => {}
        Err(error) => {
            return plugin_write_error_code(&error).map_or_else(
                || Err(super::super::map_install_error(error)),
                |code| Ok(deferred(Some(device), code, "snapshot")),
            );
        }
    }
    let mut last = Value::Null;
    for _ in 0..DESIRED_STATE_SYNC_ATTEMPTS {
        let result = match sync_one_plugin(state, user, installed_id, device).await {
            Ok(Some(result)) => result,
            Ok(None) => return Ok(last),
            Err(error) => {
                tracing::warn!(user, installed_id, status = %error.status(), "Plugin device sync failed after account commit");
                let code = error.detail_message().filter(|detail| {
                    matches!(
                        *detail,
                        "plugin_write_busy"
                            | "plugin_write_unavailable"
                            | "plugin_write_lease_lost"
                            | "plugin_write_conflict"
                    )
                });
                return Ok(match code {
                    Some(code) => with_deferred(last, Some(device), code, "plugin_ack"),
                    None => last,
                });
            }
        };
        last = result.response("merge");
        if !result.success {
            return Ok(last);
        }
        match ack_superseded(state, user, installed_id, device, &result).await {
            Ok(false) => return Ok(last),
            Ok(true) => {}
            Err(error) => {
                return plugin_write_error_code(&error).map_or_else(
                    || Err(super::super::map_install_error(error)),
                    |code| Ok(with_deferred(last, Some(device), code, "plugin_ack")),
                );
            }
        }
    }
    Ok(with_deferred(
        last,
        Some(device),
        "plugin_write_conflict",
        "plugin_ack",
    ))
}

async fn ack_superseded(
    state: &PluginState,
    user: i64,
    installed_id: i64,
    device: &str,
    result: &SyncResult,
) -> MysqlResult<bool> {
    if !needs_install(state, user, installed_id, device).await? {
        return Ok(false);
    }
    let snapshot = plugin_device_snapshot(&mut &state.mysql, user).await?;
    let canonical = snapshot.resolve_shared(user, device);
    let Some(generation) = result
        .desired_plugin_snapshot
        .as_ref()
        .and_then(|payload| payload.pointer("/plugin_sync/generation"))
        .and_then(Value::as_i64)
    else {
        return Ok(false);
    };
    if snapshot.resolve_shared(user, &result.device_id) != canonical {
        return Ok(false);
    }
    let sync = lock_plugin_sync_state(&mut &state.mysql, user).await?;
    Ok(generation < plugin_snapshot_watermark(&sync.json, &canonical, installed_id))
}

async fn prepare_devices(
    state: &PluginState,
    user: i64,
    id: i64,
    release: i64,
    reset: bool,
) -> MysqlResult<()> {
    let Some(devices) = state.devices.as_ref() else {
        return Ok(());
    };
    let user_id = i32::try_from(user).map_err(|_| coordination_error("invalid_user_id"))?;
    let targets: Vec<_> = list_devices_with_presence(devices, user_id, None, true)
        .await
        .map_err(|_| coordination_error("device_list_unavailable"))?
        .into_iter()
        .map(|device| device.execution_target_id().to_owned())
        .filter(|target| !target.is_empty())
        .collect();
    if targets.is_empty() {
        return Ok(());
    }
    prepare_installation_on_devices(state, user, id, release, &targets, reset).await
}

async fn needs_install(state: &PluginState, user: i64, id: i64, device: &str) -> MysqlResult<bool> {
    let rows: Vec<PluginDeviceInstallationRow> = state.mysql.fetch_all(
        format!("SELECT {DEVICE_COLUMNS} FROM plugin_device_installations WHERE plugin_device_installations.user_id = {user} AND plugin_device_installations.installed_kind_id IN ({id})"),
        (),
    ).await?;
    let row = if rows.is_empty() {
        None
    } else {
        let snapshot = plugin_device_snapshot(&mut &state.mysql, user).await?;
        let canonical = snapshot.resolve_shared(user, device);
        coalesce_plugin_device_rows_resolved(rows, |user, target| {
            snapshot.resolve_shared(user, target)
        })
        .into_iter()
        .find_map(|((_, device), row)| (device == canonical).then_some(row))
    };
    let installed: Option<InstalledKindRow> = state
        .mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id}"),
            (),
        )
        .await?;
    let release =
        installed.and_then(|installed| installed.json.0.to_value()["spec"]["releaseId"].as_i64());
    Ok(row.is_none_or(|row| {
        !(row.state == "installed"
            && Some(row.actual_release_id) == release
            && Some(row.desired_release_id) == release)
            && !crate::plugins_installed::sync_device::auto_update_blocked(
                &row,
                row.desired_release_id,
            )
    }))
}

fn deferred(device: Option<&str>, code: &str, stage: &str) -> Value {
    json!({
        "success": false,
        "device_id": device.unwrap_or_default(),
        "mode": "merge",
        "skills": [],
        "plugins": [],
        "mcps": [],
        "errors": [{"code": code, "stage": stage}],
        "synced": 0,
        "failed": 1,
        "skipped": 0,
        "results": [],
    })
}

fn with_deferred(mut previous: Value, device: Option<&str>, code: &str, stage: &str) -> Value {
    let Some(result) = previous.as_object_mut() else {
        return deferred(device, code, stage);
    };
    result.insert("success".into(), Value::Bool(false));
    let failed = result.get("failed").and_then(Value::as_i64).unwrap_or(0);
    result.insert("failed".into(), Value::from(failed.max(1)));
    if let Some(errors) = result.get_mut("errors").and_then(Value::as_array_mut) {
        errors.push(json!({"code": code, "stage": stage}));
    }
    previous
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_install_requires_the_first_matching_plugin_ack() {
        for ack in [
            json!({"success":false,"error":"offline"}),
            json!({"success":true,"plugins":[]}),
            json!({"success":true,"plugins":[{"id":43,"status":"synced"}]}),
        ] {
            let result = SyncResult::from_ack("device", &ack);
            let err = confirmed(Some(&result), 42).err().unwrap();
            assert_eq!(err.status(), brz_http_server::StatusCode::BAD_GATEWAY);
            assert_eq!(
                err.detail_message(),
                Some("InstalledPlugin was not acknowledged by the device: 42")
            );
        }
        let result = SyncResult::from_ack(
            "device",
            &json!({"plugins":[{"id":"42","status":"failed","name":"notes","stage":"unpack","error":" bad zip "},{"id":42,"status":"synced"}]}),
        );
        assert_eq!(
            confirmed(Some(&result), 42).err().unwrap().detail_message(),
            Some("Plugin notes failed during unpack: bad zip")
        );
    }

    #[test]
    fn confirmed_plugin_survives_receipt_write_conflict() {
        for (id, status) in [(json!(42), "synced"), (json!("42"), "source_preserved")] {
            let result = SyncResult::from_ack(
                "device",
                &json!({"success":true,"plugins":[{"id":id,"status":status}]}),
            );
            let confirmed = confirmed(Some(&result), 42).unwrap();
            let reply =
                receipt_response(confirmed, Err(coordination_error("plugin_write_conflict")))
                    .unwrap();
            assert_eq!(reply["synced"], 1);
            assert_eq!(reply["results"][0]["plugins"][0]["status"], status);
            assert_eq!(
                reply["errors"],
                json!([{"code":"plugin_write_conflict","stage":"plugin_ack"}])
            );
            assert_eq!(reply["success"], false);
            assert_eq!(reply["failed"], 1);
        }
    }

    #[test]
    fn deferred_persistence_preserves_the_device_ack() {
        let previous = json!({
            "success": true,
            "failed": 0,
            "synced": 1,
            "errors": [{"stage": "device"}],
            "results": [{"device_id": "device"}],
        });
        let result = with_deferred(
            previous,
            Some("device"),
            "plugin_write_conflict",
            "plugin_ack",
        );
        assert_eq!(result["success"], false);
        assert_eq!(result["failed"], 1);
        assert_eq!(result["synced"], 1);
        assert_eq!(result["results"], json!([{"device_id": "device"}]));
        assert_eq!(
            result["errors"],
            json!([{"stage": "device"}, {"code": "plugin_write_conflict", "stage": "plugin_ack"}])
        );
    }
}
