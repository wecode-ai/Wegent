// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Value};
use std::{
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use wegent_executor::local::app_ipc::{AppIpcError, RuntimeWorkHandler};

pub trait RuntimeRpc: RuntimeWorkHandler {
    async fn rpc(&self, method: &str, payload: Value) -> Result<Value, AppIpcError> {
        let mut envelope = json!({ "method": method });
        envelope["payload"] = payload;
        self.handle_runtime_rpc(envelope).await
    }
}

impl<T: RuntimeWorkHandler> RuntimeRpc for T {}

pub fn temp_path(prefix: &str, extension: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    std::env::temp_dir().join(format!(
        "{prefix}-{}-{nanos}.{extension}",
        std::process::id(),
    ))
}
