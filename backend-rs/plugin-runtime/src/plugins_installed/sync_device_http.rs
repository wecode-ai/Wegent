// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::plugins_installed::plugin_sync_protocol::periodic;

// Limit provenance to the request future, including reconnect publications.
// Other dispatchers (registration, background jobs) share the RPC helper.
tokio::task_local! { static SOURCE: &'static str; }

pub(in crate::plugins_installed) fn source() -> &'static str {
    SOURCE.try_with(|source| *source).unwrap_or("other")
}

/// POST /api/plugins/installed/sync-device: push the account's desired plugins
/// to one device (source `sync_installed_plugins_to_device`).
#[brz_http_server::post("/api/plugins/installed/sync-device")]
#[allow(
    clippy::too_many_arguments,
    reason = "Breeze binds each optional query parameter separately"
)]
async fn sync_installed_plugins_to_device(
    #[inject(state)] state: &PluginState,
    #[auth] actor: auth::SyncDeviceUser,
    #[header("x-request-id")] request_id: Option<&str>,
    device_id: Option<String>,
    reconcile: Option<String>,
    trigger: Option<String>,
    applied_revision: Option<String>,
    healthy: Option<String>,
) -> Result<Value, FastApiError> {
    let flag = auth::reconcile_flag(reconcile.as_deref());
    let device_id = sync_query(device_id.as_deref(), flag);
    match flag {
        Ok(true) => {
            let started = Instant::now();
            let report =
                periodic::Report::for_trigger(trigger.as_deref(), applied_revision, healthy);
            let source = match trigger.as_deref() {
                Some("periodic") => "periodic",
                Some("registration") => "registration",
                Some(_) => "explicit_other",
                None if actor.legacy_candidate() => "legacy_candidate",
                None if matches!(actor, auth::SyncDeviceUser::DeviceKey { .. }) => "unmarked_key",
                None => "unmarked_session",
            };
            let result = SOURCE
                .scope(
                    source,
                    reconcile_device_plugins(state, &actor, device_id, request_id, report.as_ref()),
                )
                .await;
            tracing::info!(
                source,
                periodic = report.is_some(),
                hit = result
                    .as_ref()
                    .is_ok_and(|value| value["unchanged"] == true),
                success = result.is_ok(),
                http_elapsed_ms = started.elapsed().as_millis() as u64,
                "plugin_reconcile_http"
            );
            result
        }
        Ok(false) => {
            let started = Instant::now();
            let source = "manual";
            let result = SOURCE
                .scope(source, async {
                    let auth::SyncDeviceUser::Session(identity) = &actor else {
                        return Err(FastApiError::unauthorized(auth::INVALID_API_KEY_DETAIL));
                    };
                    let user_id = request_session_user(state, identity).await?;
                    sync_device(state, user_id, device_id?).await
                })
                .await;
            tracing::info!(
                source,
                success = result.is_ok(),
                http_elapsed_ms = started.elapsed().as_millis() as u64,
                "plugin_sync_http"
            );
            result
        }
        Err(_) => Err(device_id.expect_err("invalid reconcile flag")),
    }
}
