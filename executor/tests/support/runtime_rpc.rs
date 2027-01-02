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

use tokio::sync::{Mutex, MutexGuard};
use wegent_executor_test_support::ScalarEnv;

/// Field drop order restores the process environment before removing its
/// directories and handing the lock to the next runtime test.
pub struct RuntimeEnv {
    pub variables: Vec<ScalarEnv>,
    pub root: tempfile::TempDir,
    _lock: MutexGuard<'static, ()>,
}

impl RuntimeEnv {
    pub async fn isolated() -> Self {
        static LOCK: Mutex<()> = Mutex::const_new(());
        let lock = LOCK.lock().await;
        let root = tempfile::tempdir().unwrap();
        let mut env = Self {
            variables: Vec::new(),
            root,
            _lock: lock,
        };
        env.variables
            .push(ScalarEnv::set("WEGENT_EXECUTOR_HOME", env.executor_home()));
        env.variables
            .push(ScalarEnv::set("CODEX_HOME", env.codex_home()));
        env
    }

    pub fn executor_home(&self) -> PathBuf {
        self.root.path().join("executor")
    }

    pub fn codex_home(&self) -> PathBuf {
        self.root.path().join("codex")
    }
}
