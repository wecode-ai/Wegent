// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Heartbeat runtime-auth follow-up (`_sync_runtime_auth_for_heartbeat_device`).
//!
//! Source: `app/api/ws/device_namespace.py::_schedule_runtime_auth_sync_after_heartbeat`
//! and `_sync_runtime_auth_for_heartbeat_device`. When a heartbeat reports the
//! Codex runtime auth file as missing, the source schedules one `asyncio` task
//! (deduped by `(user_id, device_id, "codex")` while one is in flight) that
//! skips devices with no active config on the replica. Only the primary
//! supplies the opt-in and credential, together in one query.
//! The task runs independently of the registration capability
//! sync, so this module gives it its own startup-owned bounded queue rather
//! than sharing the registration worker.
//!

use crate::config::AuthConfig;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::users_runtime_configs::{has_heartbeat_config, heartbeat_auth};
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
    let has_replica =
        crate::config::DatabaseConfig::from_env().is_ok_and(|config| config.slave_url.is_some());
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
        sync_after_heartbeat(&state, &auth, has_replica, &job).await;
        inflight
            .lock()
            .expect("runtime auth sync inflight")
            .remove(&(job.user_id, job.device_id, CODEX_RUNTIME.to_owned()));
    }
}

async fn sync_after_heartbeat(
    state: &DevicesState,
    auth_config: &AuthConfig,
    has_replica: bool,
    job: &RuntimeAuthSyncJob,
) {
    let user_id = job.user_id;
    let device_id = job.device_id.as_str();
    let mysql = &state.mysql;
    // A stale miss only delays repair until another missing-file heartbeat.
    // Never let a replica hit authorize delivery or supply the credential.
    if has_replica {
        // This serial worker must not wait for the full database timeout.
        // Only a confirmed miss can skip the authoritative read.
        let probe = has_heartbeat_config(mysql, user_id);
        match tokio::time::timeout(Duration::from_millis(150), probe).await {
            Ok(Ok(false)) => return,
            Ok(Ok(true)) => {}
            Ok(Err(error)) => tracing::warn!(%error, user_id, "heartbeat config probe failed"),
            Err(_) => tracing::warn!(user_id, "heartbeat config probe timed out"),
        }
    }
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
            state.redis.as_ref(),
            auth_config,
            &state.socketio_rpc,
            state.socketio_redis.as_ref(),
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
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    use brz_mysql::MysqlService;

    #[tokio::test]
    async fn heartbeat_skips_primary_only_on_confirmed_replica_miss() {
        for (has_replica, candidate) in [
            (true, Some(false)),
            (true, Some(true)),
            (true, None),
            (false, None),
        ] {
            let primary = MysqlRows::start_results(|_| {
                (
                    vec![
                        ("preferences", Value::Text(String::new())),
                        ("runtime_config", Value::Null),
                    ],
                    vec![],
                )
            })
            .await;
            let replica = MysqlRows::start_results(move |_| {
                // NULL simulates a decoding error for the non-null integer.
                let value = candidate.map_or(Value::Null, |_| Value::I64(1));
                let row = vec![("1", value)];
                let rows = if candidate == Some(false) {
                    vec![]
                } else {
                    vec![row.clone()]
                };
                (row, rows)
            })
            .await;
            let mysql = if has_replica {
                MysqlService::connect_lazy_read_write_with_options(
                    &primary.url,
                    &replica.url,
                    Default::default(),
                )
                .unwrap()
            } else {
                primary.mysql.clone()
            };
            let app = crate::app_test_support::app(mysql);
            let job = RuntimeAuthSyncJob {
                user_id: 237,
                device_id: "device".into(),
            };
            sync_after_heartbeat(app.devices(), &app.auth, has_replica, &job).await;

            if has_replica {
                let queries = replica.queries();
                assert_eq!(queries.len(), 1);
                assert_eq!(
                    queries[0],
                    "SELECT 1 FROM kinds WHERE user_id = ? AND kind = ? AND namespace = ? \
                     AND name = ? AND is_active IS true LIMIT 1"
                );
                assert!(
                    replica
                        .requests()
                        .iter()
                        .any(|q| q.first_integer == Some(237))
                );
                assert!(
                    !replica
                        .requests()
                        .iter()
                        .any(|q| q.sql.eq_ignore_ascii_case("BEGIN"))
                );
                if candidate == Some(false) {
                    assert!(primary.requests().is_empty());
                    continue;
                }
            }
            assert!(
                primary
                    .requests()
                    .iter()
                    .any(|q| q.sql.eq_ignore_ascii_case("COMMIT"))
            );
            let queries = primary.queries();
            assert_eq!(queries.len(), 1);
            let sql = &queries[0];
            assert_eq!(sql.matches('?').count(), 4);
            assert!(sql.contains(
                "SELECT u.preferences, (SELECT k.json FROM kinds k WHERE k.user_id = u.id"
            ));
            assert!(sql.contains(
                "k.kind = ? AND k.namespace = ? AND k.name = ? AND k.is_active IS true LIMIT 1"
            ));
            assert!(sql.ends_with("FROM users u WHERE u.id = ?"));
        }
    }
}
