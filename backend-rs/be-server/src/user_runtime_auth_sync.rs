// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use crate::{auth::SessionUser, http_compat::FastApiError, runtime_work::request_services};
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ForceSync {
    device_id: String,
    record_id: i64,
    auth_json_sha256: String,
}

#[brz_http_server::post("/api/users/me/runtime-configs/codex/force-sync")]
async fn force_sync_codex_auth(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    #[auth] user: SessionUser,
    body: ForceSync,
) -> Result<Value, FastApiError> {
    let user_id = i64::from(user.0.id);
    let device = body.device_id.trim();
    if device.is_empty() || body.record_id <= 0 {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Device is required",
        ));
    }
    let content = crate::users_runtime_configs::saved_codex_auth(mysql, user_id)
        .await?
        .filter(|value| crate::hex_sha256(value.as_bytes()) == body.auth_json_sha256)
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::CONFLICT,
                "Saved authentication changed or is missing",
            )
        })?;
    let status = wegent_runtime_work::replace_codex_auth(
        &request_services(
            mysql,
            redis.as_ref(),
            auth_config,
            socketio_rpc,
            socketio_redis.as_ref(),
        ),
        user_id,
        body.record_id,
        device,
        content,
        &body.auth_json_sha256,
    )
    .await?;
    Ok(json!({"device_id":device,"status":status}))
}

#[test]
fn force_sync_is_registered_and_requires_one_pinned_target() {
    const PATH: &str = "/api/users/me/runtime-configs/codex/force-sync";
    let methods =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == PATH)
            .fold(0, |bits, route| bits | route.methods);
    assert_eq!(methods, 1 << 5);
    assert!(
        serde_json::from_value::<ForceSync>(
            json!({"device_id":"cloud","auth_json_sha256":"saved"})
        )
        .is_err()
    );
    assert!(serde_json::from_value::<ForceSync>(json!({"record_id":1,"device_id":"cloud","auth_json_sha256":"saved","auth_json":"untrusted"})).is_err());
}
