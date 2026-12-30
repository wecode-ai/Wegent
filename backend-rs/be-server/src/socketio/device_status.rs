// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::socketio_rpc::SocketIoRpc;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;

use serde_json::Value;
use wegent_device_lifecycle::device_status;

use super::device_lifecycle::services;
use super::runtime::SocketRuntime;
use super::session::SessionSnapshot;

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub async fn status(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    runtime: &Arc<SocketRuntime>,
    snapshot: &SessionSnapshot,
    socket_id: &str,
    data: &Value,
) -> Value {
    device_status::status(
        &services(mysql, redis, task_store, socketio_rpc),
        runtime.as_ref(),
        snapshot,
        socket_id,
        data,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub async fn upgrade_status(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    runtime: &Arc<SocketRuntime>,
    snapshot: &SessionSnapshot,
    socket_id: &str,
    data: &Value,
) -> Value {
    device_status::upgrade_status(
        &services(mysql, redis, task_store, socketio_rpc),
        runtime.as_ref(),
        snapshot,
        socket_id,
        data,
    )
    .await
}
