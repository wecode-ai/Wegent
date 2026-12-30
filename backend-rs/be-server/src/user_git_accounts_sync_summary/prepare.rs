// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Prepare a shared checkout on the authorized device without holding database locks.

use crate::repository_tokens::RepositoryTokenResolver;
use crate::socketio_rpc::SocketIoRpc;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use brz_schedule::LockProvider;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use wegent_devices::device_command::{DeviceCommandServices, prepare_environment};
use wegent_http_compat::FastApiError;

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn execute(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    repository_tokens: &Arc<dyn RepositoryTokenResolver>,
    owner: i64,
    logical: &str,
    route: &str,
    environment: &str,
    request: Value,
) -> Result<Value, FastApiError> {
    let redis = optional_redis.ok_or_else(FastApiError::internal)?;
    let locks = wegent_job_runtime::request_locks(redis);
    let key = format!("wegent:lock:execution-environment-init:{environment}:{route}");
    let token = wegent_devices::device_identity_lock::lock_token();
    let lease = locks
        .try_acquire(&key, &token, 900000)
        .await
        .map_err(|_| FastApiError::internal())?
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::CONFLICT,
                "Execution environment initialization is already in progress on this device",
            )
        })?;
    let work = run(
        mysql,
        optional_redis,
        socketio_rpc,
        repository_tokens,
        owner,
        logical,
        request.to_string(),
    );
    tokio::pin!(work);
    let result = loop {
        match tokio::time::timeout(Duration::from_secs(60), &mut work).await {
            Ok(result) => break result,
            Err(_) if matches!(locks.renew_lock(&lease, 900000).await, Ok(true)) => continue,
            Err(_) => {
                break Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Execution environment initialization lease lost",
                ));
            }
        }
    };
    let _ = locks.release(&lease).await;
    match result {
        Ok(value) => Ok(value),
        Err(error) => Ok(failed(
            error
                .detail_message()
                .unwrap_or("Execution environment initialization failed"),
        )),
    }
}

fn failed(message: &str) -> Value {
    let message = message
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
        .take(512)
        .collect::<String>();
    json!({"status":"error","workspace_path":"","prepared_at":null,"error":message})
}

fn authentication_failure(result: &Value) -> bool {
    let Some((_, json)) = result["error"]
        .as_str()
        .and_then(|s| s.split_once("git-access:"))
    else {
        return false;
    };
    serde_json::from_str::<Value>(json).is_ok_and(|v| {
        matches!(
            v["code"].as_str(),
            Some("credentials-required" | "authentication-failed")
        )
    })
}

async fn run(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    repository_tokens: &Arc<dyn RepositoryTokenResolver>,
    owner: i64,
    logical: &str,
    argument: String,
) -> Result<Value, FastApiError> {
    let services = DeviceCommandServices {
        mysql,
        redis,
        socketio_rpc: socketio_rpc.as_deref(),
    };
    let mut result = prepare_environment(&services, owner, logical, argument.clone()).await?;
    if result["success"] != true
        && authentication_failure(&result)
        && super::sync::sync_configured(
            mysql,
            redis,
            socketio_rpc,
            repository_tokens,
            owner,
            logical,
        )
        .await?
    {
        result = prepare_environment(&services, owner, logical, argument).await?;
    }
    if result["success"] != true || result["exit_code"] != 0 {
        if result["exit_code"].is_null()
            && result["error"] == "No such file or directory (os error 2)"
        {
            return Ok(failed(
                "The device Executor could not start environment initialization. Upgrade or repair the Executor, then retry.",
            ));
        }
        let msg = ["stderr", "error"]
            .iter()
            .find_map(|k| result[*k].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("Execution environment initialization failed");
        return Ok(failed(msg));
    }
    Ok(
        json!({"status":"ready","workspace_path":result["stdout"]["workspacePath"].as_str().unwrap_or(""),
        "prepared_at":chrono::Utc::now().to_rfc3339(),"error":""}),
    )
}
