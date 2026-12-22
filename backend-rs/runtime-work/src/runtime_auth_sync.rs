// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::{
    RuntimeRequestServices, call_runtime_method_envelope,
    device_identity::{DeviceKindRow, KINDS_DEVICE_QUERY, identity_from_device},
    http_compat::FastApiError,
    runtime_rpc, runtime_rpc_policy,
};
use brz_http_server::StatusCode;
use serde_json::{Value, json};
const REPLACE: &str = "runtime.codex.auth.replace";

pub async fn replace_codex_auth(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    record_id: i64,
    device_id: &str,
    content: String,
    digest: &str,
) -> Result<&'static str, FastApiError> {
    let unavailable = || FastApiError::detail(StatusCode::NOT_FOUND, "Device unavailable");
    let row: DeviceKindRow = app
        .mysql
        .fetch_optional(
            format!("{KINDS_DEVICE_QUERY} AND kinds.id = ?"),
            (user_id, record_id),
        )
        .await
        .map_err(|_| FastApiError::unhandled())?
        .ok_or_else(unavailable)?;
    let identity = identity_from_device(&row).ok_or_else(unavailable)?;
    if identity.logical_device_id != device_id {
        return Err(unavailable());
    }
    let route = runtime_rpc::online_route(app.transport, user_id, identity)
        .await
        .map_err(|_| unavailable())?;
    runtime_rpc_policy::authorize(&route, REPLACE, false).ok_or_else(unavailable)?;
    // Only the backend can set envelope fields outside caller-controlled payloads.
    let request = json!({"method":REPLACE,"savedCodexAuth":content,"payload":{"userId":user_id}});
    let reply =
        call_runtime_method_envelope(app.transport, user_id, &route.socket_id, request, 30).await;
    reply
        .ok()
        .and_then(|result| receipt(&result, digest))
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                "Device did not confirm authentication replacement",
            )
        })
}

fn receipt(result: &Value, digest: &str) -> Option<&'static str> {
    match result["status"].as_str()? {
        "busy" => Some("busy"),
        "updated" if result["sha256"] == digest => Some("updated"),
        _ => None,
    }
}

#[test]
fn replacement_requires_a_matching_device_receipt() {
    let updated = json!({"status":"updated","sha256":"saved"});
    assert_eq!(receipt(&updated, "saved"), Some("updated"));
    assert_eq!(receipt(&updated, "changed"), None);
    assert_eq!(receipt(&json!({"status":"busy"}), "saved"), Some("busy"));
    assert_eq!(receipt(&json!({"success":true}), "saved"), None);
}
