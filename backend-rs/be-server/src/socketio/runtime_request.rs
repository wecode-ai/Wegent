// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Gateway adapter for verified Runtime namespace requests.

use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use brz_socket_io::ClientError;
use serde_json::Value;
use std::sync::Arc;
use wegent_runtime_work::{Ownership, RuntimeRequestIdentity};

use crate::runtime_work::request_services;

use super::auth::Identity;

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn handle(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    socketio_redis: Option<&RedisService>,
    identity: &Identity,
    credential_expires_at: Option<i64>,
    ownership: &Ownership,
    data: Value,
) -> Result<Value, ClientError> {
    wegent_runtime_work::handle_runtime_request(
        &request_services(mysql, redis, auth_config, socketio_rpc, socketio_redis),
        RuntimeRequestIdentity {
            user_id: identity.user_id,
            user_name: &identity.user_name,
            email: identity.email.as_deref(),
            credential_expires_at,
            personal_device_read: identity.auth_type == "api_key",
        },
        ownership,
        data,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn sync_runtime_auth_file(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    socketio_redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
    runtime: &str,
    content: &str,
) -> wegent_runtime_work::RuntimeAuthSync {
    wegent_runtime_work::sync_runtime_auth_file(
        &request_services(mysql, redis, auth_config, socketio_rpc, socketio_redis),
        user_id,
        device_id,
        runtime,
        content,
    )
    .await
}
