// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::MysqlService;
use brz_socket_io::ClientError;
use serde_json::Value;
use wegent_runtime_execution::workspace_cleanup_intents;

use super::{chat_support::internal_error, session::SessionSnapshot};

pub(crate) async fn claim(
    mysql: &MysqlService,
    snapshot: &SessionSnapshot,
    data: &Value,
) -> Result<Value, ClientError> {
    workspace_cleanup_intents::claim(mysql, registered(snapshot), data)
        .await
        .map_err(|_| internal_error())
}

pub(crate) async fn accept(
    mysql: &MysqlService,
    snapshot: &SessionSnapshot,
    data: &Value,
) -> Result<Value, ClientError> {
    workspace_cleanup_intents::accept(mysql, registered(snapshot), data)
        .await
        .map_err(|_| internal_error())
}

fn registered(snapshot: &SessionSnapshot) -> Option<(i64, &str)> {
    let device_id = snapshot
        .device
        .device_id
        .as_deref()
        .or(snapshot.device.reported_device_id.as_deref())
        .filter(|device_id| !device_id.is_empty())?;
    (snapshot.user_id != 0).then_some((snapshot.user_id, device_id))
}
