// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::socketio_rpc::SocketIoRpc;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;

use brz_socket_io::{ClientError, Reply};
use serde_json::Value;
use wegent_device_lifecycle::device_heartbeat;
pub(crate) use wegent_device_lifecycle::device_heartbeat::CODEX_RUNTIME;

use super::device_lifecycle::services;
use super::runtime::SocketRuntime;
use super::session::DeviceSession;

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub async fn heartbeat(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    runtime: &Arc<SocketRuntime>,
    session: &DeviceSession,
    socket_id: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    device_heartbeat::heartbeat(
        &services(mysql, redis, task_store, socketio_rpc),
        runtime.clone(),
        session,
        socket_id,
        data,
    )
    .await
}

pub(crate) async fn broadcast_slot_update(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    runtime: &SocketRuntime,
    user_id: i64,
    device_id: &str,
) -> Result<(), String> {
    device_heartbeat::broadcast_slot_update(
        &services(mysql, redis, task_store, socketio_rpc),
        runtime,
        user_id,
        device_id,
    )
    .await
}
