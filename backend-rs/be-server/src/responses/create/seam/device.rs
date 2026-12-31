// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared traditional-device routing, executor binding and turn dispatch.

use crate::task_store::TaskStore;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::Value;
use std::sync::Arc;

use crate::http_compat::FastApiError;
use crate::responses::dispatch::DispatchResources;

use super::{ExecutionRequest, build_failure_message, recover_before_dispatch, routing};
use wegent_responses_streaming::streaming_bridge::{
    DeviceAdmissionFailure, SUBTASK_NOT_DISPATCHABLE,
};

const PUBLISH_UNLESS_DELETING: &str = r"
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('PUBLISH', 'socketio', ARGV[1])
return 1
";

/// `ExecutionDispatcher._resolve_device_route_id` (`dispatcher.py:391-415`):
/// map a submitted device identity to its heartbeat connection route. A missing
/// owned row falls back to the submitted route; it never errors or drops the
/// device routing.
pub(super) async fn resolve_device_route_id(
    mysql: &MysqlService,
    request: &ExecutionRequest,
    device_id: Option<&str>,
    owner_user_id: i64,
) -> Result<Option<String>, FastApiError> {
    let Some(device_id) = device_id else {
        return Ok(None);
    };
    if request.user.get("id").and_then(Value::as_i64).is_none()
        || has_fork_workspace_archive(request)
    {
        return Ok(Some(device_id.to_string()));
    }
    let registration = if request.is_subscription {
        crate::device_identity::resolve_session_device(mysql, owner_user_id, device_id).await
    } else {
        crate::device_identity::resolve_owned_device_alias(mysql, owner_user_id, device_id).await
    };
    match registration {
        Ok(Some(device)) => Ok(Some(crate::device_identity::device_connection_route_id(
            &device,
        ))),
        Ok(None) => Ok(Some(device_id.to_string())),
        Err(error) => {
            tracing::error!(%error, task_id = request.task_id, "device route resolution failed");
            Err(FastApiError::internal())
        }
    }
}

/// `_has_fork_workspace_archive`: a fork runtime with a stored archive keeps
/// its submitted route.
fn has_fork_workspace_archive(request: &ExecutionRequest) -> bool {
    request
        .fork_runtime
        .as_ref()
        .and_then(|runtime| runtime.get("workspaceArchive"))
        .and_then(|archive| archive.get("storageKey"))
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
}

/// `ExecutionDispatcher._dispatch_websocket` (`dispatcher.py:571-620`): set
/// the device executor on the subtask, emit the START pair on `/chat`, then
/// publish `task:execute` to the device room.
pub(super) async fn dispatch_device_turn(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    request: &ExecutionRequest,
    created_task: Option<crate::internal_callback::emitter::CreatedTask>,
    device_route: &str,
    owner_user_id: i64,
) -> Result<(), FastApiError> {
    let tables = set_subtask_executor(
        mysql,
        optional_redis,
        task_store,
        request,
        device_route,
        owner_user_id,
    )
    .await?;
    let Some(redis) = optional_redis else {
        tracing::error!(task_id = request.task_id, "device dispatch has no Redis");
        return Err(FastApiError::internal());
    };
    let shell = routing::shell_type(request);
    if let Err(error) = crate::internal_callback::publish_chat_start(
        redis,
        request.task_id,
        request.subtask_id,
        Value::String(request.bot_name.clone()),
        &shell,
        request.message_id,
    )
    .await
    {
        tracing::error!(%error, task_id = request.task_id, "chat:start emit failed");
        return Err(FastApiError::internal());
    }
    if let Some(created) = created_task.as_ref()
        && let Err(error) =
            crate::internal_callback::publish_task_created(redis, request.task_id, created).await
    {
        tracing::error!(%error, task_id = request.task_id, "task:created emit failed");
        return Err(FastApiError::internal());
    }
    let mut payload = super::super::dispatch::device_execution_payload(request, device_route);
    apply_device_binding(&mut payload, owner_user_id, device_route);
    let host = crate::socketio_emit::uuid4_hex();
    if !request.request_id.is_empty() {
        let request_id = request.request_id.clone();
        payload["request_id"] = Value::String(request_id);
    }
    let message = crate::socketio_emit::device_execution_message_with_host(
        "task:execute",
        &payload,
        "/local-executor",
        &format!("device:{owner_user_id}:{device_route}"),
        &host,
    );
    let fence_key = format!("task:delete-fence:{}", request.task_id);
    if request.is_subscription {
        // Serialize the final publish with cancellation. A committed cancellation
        // invalidates the assistant even if a later turn uses the same device.
        use brz_mysql::MysqlTransaction as _;
        let sql = format!(
            "SELECT t.id FROM {} t STRAIGHT_JOIN {} s ON s.task_id=t.id \
             WHERE t.id=? AND t.user_id=? AND t.is_active IN (1,2) AND t.kind='Task' \
             AND s.id=? AND s.user_id=t.user_id AND s.status='RUNNING' AND s.executor_name=? \
             AND JSON_UNQUOTE(JSON_EXTRACT(t.json,'$.status.status'))='RUNNING' FOR UPDATE",
            tables.tasks, tables.subtasks
        );
        let mut delivered = false;
        let result = crate::transaction_outcome::run(
            mysql,
            async |tx| {
                let bound: Option<i64> = tx
                    .fetch_optional(
                        sql,
                        (
                            request.task_id,
                            owner_user_id,
                            request.subtask_id,
                            format!("device-{device_route}"),
                        ),
                    )
                    .await
                    .map_err(|error| {
                        tracing::error!(%error, "subscription publication check failed");
                        FastApiError::internal()
                    })?;
                if bound.is_none() {
                    return Err(FastApiError::detail(
                        StatusCode::CONFLICT,
                        "Subscription turn superseded",
                    ));
                }
                publish_device(redis, request.task_id, fence_key, &message).await?;
                delivered = true;
                Ok(crate::transaction_outcome::Completion::Commit(()))
            },
            FastApiError::internal,
        )
        .await;
        // This transaction only holds a lock. The RUNNING write committed
        // before it began, and a confirmed publish can no longer be rejected.
        if delivered && result.is_err() {
            tracing::warn!(
                task_id = request.task_id,
                subtask_id = request.subtask_id,
                "subscription publication succeeded before the lock transaction failed"
            );
            return Ok(());
        }
        return result;
    }
    publish_device(redis, request.task_id, fence_key, &message).await
}

async fn publish_device(
    redis: &brz_redis::RedisService,
    task_id: i64,
    fence_key: String,
    message: &str,
) -> Result<(), FastApiError> {
    use brz_redis::Redis as _;
    let published: Result<i64, _> = redis
        .eval(PUBLISH_UNLESS_DELETING, [fence_key], [message])
        .await;
    match published {
        Ok(1) => Ok(()),
        Ok(_) => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Task deletion prevents device execution",
        )),
        Err(error) => {
            tracing::error!(%error, task_id, "task:execute publish failed");
            Err(FastApiError::internal())
        }
    }
}

/// The binding committed before dispatch supersedes any previous executor.
/// Keep the user's field order when removing credentials from the wire view.
fn apply_device_binding(payload: &mut Value, owner: i64, route: &str) {
    payload["executor_name"] = Value::String(format!("device-{route}"));
    payload["executor_namespace"] = Value::String(format!("user-{owner}"));
    if let Some(user) = payload.get_mut("user").and_then(Value::as_object_mut) {
        user.shift_remove("git_token");
        user.shift_remove("gitToken");
    }
    payload["git_auth_transport"] = serde_json::json!("device_local");
}

/// `SubtaskStore.update_executor_info` (`dispatcher.py:417-454`): the subtask's
/// executor identity must name the device before its progress/result events
/// pass the device namespace's ownership check.
async fn set_subtask_executor(
    mut pool: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    request: &ExecutionRequest,
    runtime_device_id: &str,
    owner_user_id: i64,
) -> Result<wegent_task_store::task_store_edit::MessageEditTables, FastApiError> {
    let redis = optional_redis.ok_or_else(FastApiError::internal)?;
    let turn = wegent_execution_completion::persist::DeviceTurn {
        task: request.task_id,
        assistant: request.subtask_id,
        owner: owner_user_id,
    };
    let tables = task_store
        .message_edit_tables(turn.task)
        .await
        .map_err(|_| FastApiError::internal())?;
    let route = task_store
        .task_write_route_on(&mut pool, request.task_id)
        .await
        .map_err(|error| {
            tracing::error!(%error, task_id = request.task_id, "device binding task route lookup failed");
            FastApiError::internal()
        })?;
    let mysql = match route.user_key() {
        Some(owner) => pool.route(owner),
        None => pool.route(crate::task_routing::ByTaskId(request.task_id as u64)),
    };
    crate::transaction_outcome::run(
        &mysql,
        async |transaction| {
            let registration = crate::device_records::lock_online_device_for_binding(
                transaction,
                redis,
                owner_user_id,
                runtime_device_id,
                request.is_subscription,
            )
            .await
            .map_err(|error| {
                tracing::error!(%error, subtask_id = request.subtask_id, "executor update failed");
                FastApiError::internal()
            })?;
            if !registration.is_some_and(|device| {
                crate::device_identity::device_connection_route_id(&device) == runtime_device_id
            }) {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Selected device is offline",
                ));
            }
            if !turn
                .bind(transaction, &tables, runtime_device_id)
                .await
                .map_err(|error| {
                    tracing::error!(%error, "device binding failed");
                    FastApiError::internal()
                })?
            {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    SUBTASK_NOT_DISPATCHABLE,
                ));
            }
            Ok(crate::transaction_outcome::Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    if !turn
        .mark_running(&mysql, task_store.as_ref(), &tables, runtime_device_id)
        .await
        .map_err(|error| {
            tracing::error!(%error, "device running transition failed");
            FastApiError::internal()
        })?
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            SUBTASK_NOT_DISPATCHABLE,
        ));
    }
    Ok(tables)
}

/// Dispatch the Responses turn through the ordinary traditional-device path.
pub(crate) async fn dispatch_responses_device(
    state: &Arc<DispatchResources>,
    request: &mut ExecutionRequest,
    device_route: &str,
    retry_index_write: bool,
) -> Result<(), FastApiError> {
    recover_before_dispatch(state, request, Some(device_route)).await?;
    let dispatched = dispatch_device_turn(
        &state.requests.mysql,
        state.requests.redis.as_ref(),
        &state.requests.task_store,
        request,
        None,
        device_route,
        request.user_id,
    )
    .await;
    if let Err(error) = &dispatched {
        settle_responses_device_failure(
            state,
            DeviceAdmissionFailure {
                task_id: request.task_id,
                subtask_id: request.subtask_id,
                user_id: request.user_id,
                message_id: request.message_id,
                error: build_failure_message(error),
            },
            retry_index_write,
        )
        .await;
    }
    dispatched
}

pub(crate) async fn settle_responses_device_failure(
    state: &Arc<DispatchResources>,
    failure: DeviceAdmissionFailure<'_>,
    retry_index_write: bool,
) {
    if state.requests.redis.is_some() {
        crate::internal_callback::process_device_dispatch_failure(
            state,
            failure.task_id,
            failure.subtask_id,
            failure.message_id,
            failure.error,
            retry_index_write,
        )
        .await;
    } else {
        use crate::responses::dispatch::{ConsumerState, finalize_executor_failure};
        finalize_executor_failure(
            &ConsumerState::from_dispatch(state),
            failure.task_id,
            failure.subtask_id,
            failure.user_id,
            failure.message_id,
            (failure.error, "EXECUTOR_DISPATCH_FAILED"),
        )
        .await;
    }
}

/// Admit a device Responses turn to the startup-owned supervisor after the
/// callback reader exists. The request path can then be cancelled without
/// cancelling the RUNNING transition or the subsequent `task:execute` emit.
pub(crate) fn enqueue_responses_device(
    state: &Arc<DispatchResources>,
    request: Box<ExecutionRequest>,
    device_route: &str,
) -> Result<(), FastApiError> {
    let (task_id, subtask_id) = (request.task_id, request.subtask_id);
    if state.hooks.responses_dispatch.submit(
        crate::responses::dispatch::DefaultDispatchJob::Device {
            request,
            device_route: device_route.to_owned(),
            consumer: Box::new(crate::responses::dispatch::ConsumerState::from_dispatch(
                state,
            )),
        },
    ) {
        return Ok(());
    }
    tracing::error!(task_id, subtask_id, "device dispatch queue unavailable");
    Err(FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Device dispatch queue unavailable",
    ))
}

#[test]
fn device_binding_overwrites_stale_executor_and_preserves_public_user_order() {
    let mut payload = serde_json::json!({
        "user": {
            "id": 7, "name": "test", "git_domain": null, "git_token": "private",
            "git_id": 1, "gitToken": "private", "git_login": "test", "git_email": null
        },
        "executor_name": "old",
        "executor_namespace": ""
    });
    apply_device_binding(&mut payload, 11, "app-record-42");
    assert_eq!(payload["executor_name"], "device-app-record-42");
    assert_eq!(payload["executor_namespace"], "user-11");
    assert_eq!(payload["user"]["id"], 7);
    assert_eq!(payload["git_auth_transport"], "device_local");
    assert_eq!(
        payload["user"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "id",
            "name",
            "git_domain",
            "git_id",
            "git_login",
            "git_email"
        ]
    );
}
