// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Heartbeat runtime-auth follow-up (`_sync_runtime_auth_for_heartbeat_device`).
//!
//! Source: `app/api/ws/device_namespace.py::_schedule_runtime_auth_sync_after_heartbeat`
//! and `_sync_runtime_auth_for_heartbeat_device`. When a heartbeat reports the
//! Codex runtime auth file as missing, the source schedules one `asyncio` task
//! (deduped by `(user_id, device_id, "codex")` while one is in flight) that
//! reads the user's preferences and Codex credential in one query.
//! The task runs independently of the registration capability
//! sync, so this module gives it its own startup-owned bounded queue rather
//! than sharing the registration worker.
//!

use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::users_runtime_configs::heartbeat_auth;
use wegent_devices::DevicesState;

use super::device_heartbeat::CODEX_RUNTIME;

/// `_runtime_auth_sync_inflight` key: `(user_id, device_id, runtime)`.
pub(crate) type InflightKey = (i64, String, String);

/// One heartbeat's deferred runtime-auth sync.
pub(crate) struct RuntimeAuthSyncJob {
    pub user_id: i64,
    pub device_id: String,
}

/// The worker loop. Runs until the queue closes or the process shuts down.
pub(crate) async fn run_worker(
    mut jobs: mpsc::Receiver<RuntimeAuthSyncJob>,
    state: Arc<DevicesState>,
    auth: AuthConfig,
    shutdown: Arc<crate::shutdown_state::ShutdownState>,
    inflight: Arc<Mutex<HashSet<InflightKey>>>,
) {
    loop {
        let job = tokio::select! {
            job = jobs.recv() => job,
            () = tokio::time::sleep(Duration::from_secs(1)) => {
                if shutdown.is_terminating() {
                    return;
                }
                continue;
            }
        };
        let Some(job) = job else {
            return;
        };
        if shutdown.is_terminating() {
            return;
        }
        sync_after_heartbeat(
            &state.mysql,
            state.redis.as_ref(),
            &auth,
            &state.socketio_rpc,
            state.socketio_redis.as_ref(),
            job.user_id,
            &job.device_id,
        )
        .await;
        inflight
            .lock()
            .expect("runtime auth sync inflight")
            .remove(&(job.user_id, job.device_id, CODEX_RUNTIME.to_owned()));
    }
}

async fn sync_after_heartbeat(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    socketio_redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
) {
    // Transactions pin reads to the primary. Replica lag after opt-out or
    // credential rotation must not restore an obsolete auth file on a device.
    let snapshot = match mysql
        .with_transaction(async |transaction| heartbeat_auth(transaction, user_id).await)
        .await
    {
        Ok(snapshot) => snapshot,
        Err(error) => {
            tracing::warn!(
                %error,
                user_id,
                device = %device_id,
                "runtime auth heartbeat sync read failed"
            );
            return;
        }
    };
    let Some(snapshot) = snapshot else {
        tracing::warn!(
            user_id,
            device = %device_id,
            "Runtime auth sync skipped: user not found"
        );
        return;
    };
    let content = match snapshot.auth_file() {
        Ok(Some(content)) => content,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(?error, user_id, device = %device_id, "runtime auth heartbeat sync failed");
            return;
        }
    };
    if let wegent_runtime_work::RuntimeAuthSync::Failed(reason) =
        super::runtime_request::sync_runtime_auth_file(
            mysql,
            redis,
            auth_config,
            socketio_rpc,
            socketio_redis,
            user_id,
            device_id,
            CODEX_RUNTIME,
            &content,
        )
        .await
    {
        tracing::warn!(user_id, device = %device_id, reason, "runtime auth heartbeat sync did not complete");
    }
}

#[cfg(test)]
mod tests {
    use brz_mysql::{
        FromMysqlRow, MysqlArgs, MysqlError, MysqlExecution, MysqlResult, MysqlTransaction,
    };
    use futures_util::Stream;

    use super::*;

    /// Records the heartbeat query budget without a database.
    #[derive(Default)]
    struct RecordingTransaction {
        statements: Vec<(String, usize)>,
    }

    impl MysqlTransaction for RecordingTransaction {
        async fn execute<S, A>(&mut self, _: S, _: A) -> MysqlResult<MysqlExecution>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
        {
            panic!("unexpected write")
        }

        async fn fetch_optional<S, A, T>(&mut self, sql: S, args: A) -> MysqlResult<Option<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            let sql = sql
                .as_ref()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            self.statements.push((sql, args.len()));
            Ok(None)
        }

        async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Err(MysqlError::RowNotFound)
        }

        fn fetch<'a, S, A, T>(
            &'a mut self,
            _: S,
            _: A,
        ) -> impl Stream<Item = MysqlResult<T>> + Send + 'a
        where
            S: AsRef<str> + Send + 'a,
            A: MysqlArgs + Send + 'a,
            T: FromMysqlRow + Send + 'a,
        {
            futures_util::stream::empty()
        }

        async fn fetch_all<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<Vec<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            Ok(Vec::new())
        }
    }

    #[tokio::test]
    async fn heartbeat_reads_only_preferences_and_the_active_runtime_document_once() {
        let mut transaction = RecordingTransaction::default();
        assert!(
            heartbeat_auth(&mut transaction, 237)
                .await
                .unwrap()
                .is_none()
        );
        let statements = transaction.statements;
        assert_eq!(statements.len(), 1);
        let (sql, args) = &statements[0];
        assert_eq!(*args, 4);
        assert!(
            sql.contains(
                "SELECT u.preferences, (SELECT k.json FROM kinds k WHERE k.user_id = u.id"
            )
        );
        assert!(sql.contains(
            "k.kind = ? AND k.namespace = ? AND k.name = ? AND k.is_active IS true LIMIT 1"
        ));
        assert!(sql.ends_with("FROM users u WHERE u.id = ?"));
    }
}
