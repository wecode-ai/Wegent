// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    DEFAULT_COMMAND_TIMEOUT_SECONDS, RuntimeRequestServices, call_device_command, command_payload,
    runtime_rpc,
};
use crate::http_compat::FastApiError;
use crate::{
    device_commands::replace_codex_auth_command,
    device_identity::{DeviceKindRow, KINDS_DEVICE_QUERY, identity_from_device},
    runtime_rpc_policy,
    runtime_work::call_runtime_method,
};
use brz_http_server::StatusCode;
use serde_json::{Map, Value, json};

const RESTART: &str = "runtime.codex.app_server.restart";

/// Pin both operations to the confirmed installation and socket. Never re-resolve an alias.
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
    let route = runtime_rpc::online_route(app, user_id, identity)
        .await
        .map_err(|_| unavailable())?;
    runtime_rpc_policy::authorize(&route, RESTART, false).ok_or_else(unavailable)?;
    write_auth(app, user_id, &route, content, digest).await?;
    let restart = call_runtime_method(
        app.transport,
        user_id,
        &route.socket_id,
        RESTART,
        json!({"ifIdle":true}),
        30,
    )
    .await;
    Ok(match restart {
        Ok(result) if result["restarted"] == true => "restarted",
        Ok(result) if result["requiresConfirmation"] == true => "busy",
        _ => "unconfirmed",
    })
}

async fn write_auth(
    app: &RuntimeRequestServices<'_>,
    user_id: i64,
    route: &runtime_rpc::Route,
    content: String,
    digest: &str,
) -> Result<(), FastApiError> {
    let params = Map::from_iter([(
        "env".into(),
        json!({"WEGENT_RUNTIME_CONFIG_RUNTIME":"codex","WEGENT_RUNTIME_CONFIG_CONTENT":content}),
    )]);
    let payload = command_payload(
        "replace_codex_auth",
        &replace_codex_auth_command(),
        &params,
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
        1024,
    )
    .map_err(|_| FastApiError::unhandled())?;
    let ack = call_device_command(
        app,
        user_id,
        &route.runtime_device_id,
        &route.socket_id,
        payload,
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
    )
    .await;
    if ack.is_ok_and(|result| confirmed(&result, digest)) {
        Ok(())
    } else {
        Err(FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Device did not confirm authentication replacement",
        ))
    }
}

fn confirmed(ack: &Value, digest: &str) -> bool {
    let Ok(result) = serde_json::from_str::<Value>(ack["stdout"].as_str().unwrap_or_default())
    else {
        return false;
    };
    ack["success"] == true && result["status"] == "replaced" && result["sha256"] == digest
}

#[test]
fn replacement_requires_a_matching_device_receipt() {
    let receipt = |status: &str| json!({"success":true,"stdout":json!({"status":status,"sha256":"saved"}).to_string()});
    assert!(confirmed(&receipt("replaced"), "saved"));
    assert!(!confirmed(&receipt("skipped_existing"), "saved"));
    assert!(!confirmed(&receipt("replaced"), "changed"));
    assert!(!confirmed(&json!({"success":true}), "saved"));
}
