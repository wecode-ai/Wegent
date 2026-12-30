// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/chat` `chat:cancel` and `chat:guide`.
//!
//! Sources: `app/api/ws/chat_namespace.py::on_chat_cancel` /
//! `on_chat_guide`, `app/services/chat/operations/cancel.py` (`is_stream_alive`,
//! `finalize_stuck_cancellation`), `app/services/execution/dispatcher.py::cancel`,
//! and `app/services/chat/guidance_queue.py`.
//!
//! `chat:cancel`'s device branch (`executor_name` = `device-<id>`) emits
//! `task:cancel` to the device room; the Chat-shell branch sets the Redis
//! cancellation flag. Other shells send the cancellation to executor-manager.
//!

use crate::executor_manager::ExecutorManager;
use crate::permissions::ResourceLookup;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use std::time::Duration;

use brz_mysql::{Json, MysqlResult, MysqlRow, MysqlTransaction as _};
use brz_socket_io::{ClientError, Reply};
use chrono::{SecondsFormat, Utc};
use serde_json::{Map, Value, json};

use crate::json_compat::python_json_value;
use crate::responses::dispatch::DispatchResources;
use crate::socketio::chat_session::ChatSession;
use crate::socketio::device_lifecycle::publish_room_event;
use crate::socketio::runtime::{EXECUTOR_NAMESPACE, SocketRuntime};
use crate::task_store::{subtask_column_index, task_update_timestamp};

use super::chat_support::{access_denied, error_ack, expired, internal_error};
use wegent_execution_runtime::stream_state::{cancel_key, is_cancelled, request_cancellation};

/// Wait for an active chat-shell SSE consumer to settle its own cancellation.
/// The consumer polls the flag once per second and flushes buffered deltas
/// before completion, so it owns terminal persistence while it is alive.
const CHAT_CANCEL_GRACE: Duration = Duration::from_millis(2_500);
/// Reuse the SSE consumer's one-second polling cadence while waiting for it.
const CANCEL_POLL_INTERVAL: Duration = Duration::from_secs(1);
const CANCELLING_STUCK_TIMEOUT_SECONDS: i64 = 1800;

/// `on_chat_cancel`.
pub(crate) async fn cancel(
    state: &Arc<DispatchResources>,
    runtime: &Arc<SocketRuntime>,
    session: &ChatSession,
    socket_id: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let Some(subtask_id) = data.get("subtask_id").and_then(python_integer) else {
        return Ok(Reply::payload(error_ack(
            "Invalid payload: subtask_id: Input should be a valid integer",
        )));
    };
    if let Some(pending) = expired(session, state.requests.redis.as_ref(), runtime, socket_id) {
        return Ok(Reply::payload(pending.await));
    }
    let user_id = session.user_id();
    if user_id == 0 {
        return Ok(Reply::payload(error_ack("Not authenticated")));
    }
    let info = match subtask_for_cancel(&state.requests.task_store, subtask_id).await? {
        Some(info) => info,
        None => return Ok(Reply::payload(error_ack("Subtask not found"))),
    };
    if !matches!(info.status.as_str(), "PENDING" | "RUNNING") {
        return Ok(Reply::payload(error_ack(&format!(
            "Cannot cancel subtask in {} state",
            info.status
        ))));
    }
    let device_id = info.device_id();
    let shell_type = data
        .get("shell_type")
        .and_then(Value::as_str)
        .unwrap_or("Chat");
    if let Some(ack) = access_denied(
        &state.requests.mysql,
        &state.requests.task_store,
        session,
        info.task_id,
        "chat:cancel",
    )
    .await?
    {
        return Ok(Reply::payload(ack));
    }
    let expected = match data.get("execution_attempt_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if !id.is_empty() && id.trim() == id => Some(id.as_str()),
        _ => return Ok(Reply::payload(error_ack("Invalid execution_attempt_id"))),
    };
    let Some(attempt) = mark_attempt_cancelling(
        &state.requests.mysql,
        &state.requests.task_store,
        info.task_id,
        subtask_id,
        expected,
    )
    .await?
    else {
        return Ok(Reply::payload(error_ack("Subtask is no longer running")));
    };
    let delivered = deliver_cancel(
        state.requests.redis.as_ref(),
        &state.hooks.mutations.executor_manager,
        runtime,
        user_id,
        &info,
        subtask_id,
        shell_type,
        &attempt,
    )
    .await?;
    if device_id.is_none() && shell_type == "Chat" {
        let client_partial_content = data
            .get("partial_content")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if wait_for_chat_cancellation(
            &state.requests.mysql,
            state.requests.redis.as_ref(),
            &state.requests.task_store,
            info.task_id,
            subtask_id,
        )
        .await
        {
            tracing::info!(
                task_id = info.task_id,
                subtask_id,
                "chat:cancel settled by streaming runtime"
            );
            return Ok(Reply::payload(json!({"success": true, "finalized": true})));
        }
        process_local_cancellation(
            state,
            info.task_id,
            subtask_id,
            client_partial_content,
            &attempt,
        )
        .await?;
        if crate::chat_guidance::expire_pending_guidance(
            state.requests.redis.as_ref(),
            info.task_id,
            subtask_id,
            true,
        )
        .await
        .is_err()
        {
            tracing::warn!(
                task_id = info.task_id,
                subtask_id,
                "could not expire cancelled Chat Shell guidance"
            );
        }
        // The missing consumer cannot run the SSE finally branch, so close its
        // cancel lifecycle explicitly after the local terminal transition.
        wegent_execution_runtime::stream_state::unregister_stream(
            state.requests.redis.as_ref(),
            subtask_id,
        )
        .await;
        tracing::info!(
            task_id = info.task_id,
            subtask_id,
            "chat:cancel finalized locally after runtime timeout"
        );
        return Ok(Reply::payload(json!({"success": true, "finalized": true})));
    }
    // A non-Chat executor can lose its runtime before the turn is dispatched.
    // Keep the recovery fallback for that path while Chat waits for its SSE
    // consumer above.
    if !stream_alive(state.requests.redis.as_ref(), info.task_id, subtask_id).await? {
        process_local_cancellation(state, info.task_id, subtask_id, "", &attempt).await?;
        tracing::info!(
            task_id = info.task_id,
            subtask_id,
            "chat:cancel finalized locally (stream runtime gone)"
        );
        return Ok(Reply::payload(json!({"success": true, "finalized": true})));
    }
    if !delivered {
        return Ok(Reply::payload(error_ack(
            "Runtime did not acknowledge cancellation",
        )));
    }
    Ok(Reply::payload(json!({"success": true})))
}

/// Delivery failure alone does not prove that an executor stopped streaming.
async fn stream_alive(
    optional_redis: Option<&RedisService>,
    task_id: i64,
    subtask_id: i64,
) -> Result<bool, ClientError> {
    use brz_redis::Redis as _;

    let Some(redis) = optional_redis else {
        return Err(internal_error());
    };
    let raw = redis
        .get::<_, String>(format!("chat:task_streaming:{task_id}"))
        .await
        .map_err(|error| {
            tracing::warn!(%error, task_id, subtask_id, "cancel liveness read failed");
            internal_error()
        })?;
    let status = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    Ok(status.as_ref().is_some_and(|status| {
        status.get("subtask_id").and_then(python_integer) == Some(subtask_id)
            && status
                .get("last_activity_at")
                .and_then(Value::as_str)
                .and_then(|stamp| chrono::DateTime::parse_from_rfc3339(stamp).ok())
                .is_some_and(|stamp| {
                    Utc::now().signed_duration_since(stamp).num_seconds()
                        <= CANCELLING_STUCK_TIMEOUT_SECONDS
                })
    }))
}

/// Publish the terminal cancellation event through the shared callback path.
/// This preserves partial streamed content, cleans streaming state, and emits
/// the same terminal frames as a runtime cancellation callback.
async fn process_local_cancellation(
    state: &Arc<DispatchResources>,
    task_id: i64,
    subtask_id: i64,
    client_partial_content: &str,
    attempt: &str,
) -> Result<(), ClientError> {
    // Server-side streaming state can be newer than the client's rendered
    // snapshot, especially when the consumer dies after flushing deltas.
    let accumulated_content = match state.requests.redis.as_ref() {
        Some(redis) => {
            crate::internal_callback::session::get_accumulated_content(redis, subtask_id).await
        }
        None => String::new(),
    };
    let partial_content = if accumulated_content.trim().is_empty() {
        client_partial_content
    } else {
        accumulated_content.as_str()
    };
    let event = crate::internal_callback::event::ExecutionEvent::new(
        crate::internal_callback::event::EventType::Cancelled,
        task_id,
        subtask_id,
    );
    let mut event = event;
    event.result = Some(json!({ "value": partial_content }));
    event
        .data
        .insert("execution_attempt_id".into(), json!(attempt));
    crate::internal_callback::process_execution_event(state, event, None, None)
        .await
        .map_err(|_| internal_error())
}

/// Wait briefly for the active consumer to observe the cancel flag and commit
/// a terminal status. Stale streaming metadata cannot block local recovery.
async fn wait_for_chat_cancellation(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    subtask_id: i64,
) -> bool {
    let deadline = tokio::time::Instant::now() + CHAT_CANCEL_GRACE;
    loop {
        if cancellation_settled(mysql, redis, task_store, task_id, subtask_id).await {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep_until(deadline.min(tokio::time::Instant::now() + CANCEL_POLL_INTERVAL))
            .await;
    }
}

/// The live streaming consumer removes its cancel flag when it exits. A
/// terminal subtask status means this consumer or a callback committed the
/// outcome, so there is no local work left to do.
async fn cancellation_settled(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    subtask_id: i64,
) -> bool {
    if let Some(redis) = optional_redis
        && is_cancelled(redis, &cancel_key(subtask_id)).await
    {
        return false;
    }
    let tables = crate::internal_callback::tables(task_store);
    mysql
        .route(crate::task_routing::ByTaskId(task_id as u64))
        .fetch_optional::<_, _, brz_mysql::MysqlRow>(
            format!(
                "SELECT 1 FROM {} WHERE id = ? AND task_id = ? AND status IN ('COMPLETED', 'FAILED', 'CANCELLED')",
                tables.subtasks
            ),
            (subtask_id, task_id),
        )
        .await
        .inspect_err(|error| {
            tracing::warn!(%error, task_id, subtask_id, "chat:cancel settled read failed");
        })
        .is_ok_and(|row| row.is_some())
}

/// One subtask's cancel-relevant fields (`_get_subtask_for_cancel`).
struct CancelInfo {
    task_id: i64,
    status: String,
    executor_name: Option<String>,
}

impl CancelInfo {
    fn device_id(&self) -> Option<&str> {
        self.executor_name.as_deref()?.strip_prefix("device-")
    }
}

/// `_get_subtask_for_cancel`.
///
/// `subtask_store.get_by_id` shares the sharded full-row lookup with
/// `get_basic_by_id`, including the legacy-id migration probe; the typed row
/// carries `executor_name` for the device cancel route.
async fn subtask_for_cancel(
    task_store: &Arc<dyn TaskStore>,
    subtask_id: i64,
) -> Result<Option<CancelInfo>, ClientError> {
    let row = task_store
        .streaming_subtask_by_id(subtask_id)
        .await
        .map_err(|error| {
            tracing::error!(%error, subtask_id, "chat:cancel subtask read failed");
            internal_error()
        })?;
    Ok(row.map(|row| CancelInfo {
        task_id: row.task_id,
        status: row.status,
        executor_name: row.executor_name,
    }))
}

/// Record cancellation under the same parent lock used by terminal callbacks.
#[cfg(test)]
pub(crate) async fn mark_cancelling(
    state: &crate::AppState,
    task_id: i64,
    subtask_id: i64,
) -> Result<bool, ClientError> {
    Ok(
        mark_attempt_cancelling(&state.mysql, &state.task_store, task_id, subtask_id, None)
            .await?
            .is_some(),
    )
}

async fn mark_attempt_cancelling(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    subtask_id: i64,
    expected: Option<&str>,
) -> Result<Option<String>, ClientError> {
    use crate::internal_callback::completion::dispatchable_task_status;

    let tables = crate::internal_callback::tables(task_store);
    mysql.route(crate::task_routing::ByTaskId(task_id as u64))
        .with_transaction(async |tx| {
            let Some(mut payload) = lock_cancel_task(tx, tables.tasks, task_id).await? else {
                return Ok(None);
            };
            let attempt = super::chat_trigger::device_attempt_id(&payload, subtask_id);
            if expected.is_some_and(|expected| expected != attempt) {
                return Ok(None);
            }
            let already_cancelling = payload.pointer("/status/status").and_then(Value::as_str)
                == Some("CANCELLING");
            if !already_cancelling && dispatchable_task_status(&payload).is_none() {
                return Ok(None);
            }
            let live: Option<i64> = tx.fetch_optional(
                format!("SELECT id FROM {} WHERE id = ? AND task_id = ? AND status IN ('PENDING', 'RUNNING') FOR UPDATE", tables.subtasks),
                (subtask_id, task_id),
            ).await?;
            if live.is_none() {
                return Ok(None);
            }
            if !already_cancelling {
                let now = local_isoformat();
                payload["status"]["status"] = json!("CANCELLING");
                payload["status"]["errorMessage"] = json!("");
                payload["status"]["updatedAt"] = json!(now);
                payload["status"]["completedAt"] = Value::Null;
                tx.execute(
                    crate::task_store::update_task_json_statement(tables.tasks),
                    (python_json_value(&payload), task_update_timestamp(), task_id),
                ).await?;
            }
            Ok(Some(attempt))
        })
        .await
        .map_err(|error| {
            tracing::error!(%error, task_id, "chat:cancel intent transaction failed");
            internal_error()
        })
}

async fn lock_cancel_task(
    tx: &mut impl brz_mysql::MysqlTransaction,
    table: &str,
    task_id: i64,
) -> MysqlResult<Option<Value>> {
    use wegent_task_store::projection::task_column;

    let task: Option<MysqlRow> = tx
        .fetch_optional(
            crate::task_store::task_for_update_first_statement(table),
            (task_id,),
        )
        .await?;
    let Some(task) = task else { return Ok(None) };
    if !crate::internal_callback::completion::is_active_task(&task)
        || task_column::<String>(&task, "namespace").as_deref() == Some("system")
    {
        return Ok(None);
    }
    let payload = task_column::<Json<Value>>(&task, "json")
        .ok_or_else(|| brz_mysql::MysqlError::ColumnNotFound("task json".into()))?;
    Ok(Some(payload.0))
}

/// `ExecutionDispatcher.cancel` for the migrated routing branches.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn deliver_cancel(
    optional_redis: Option<&RedisService>,
    executor_manager: &ExecutorManager,
    runtime: &Arc<SocketRuntime>,
    user_id: i64,
    info: &CancelInfo,
    subtask_id: i64,
    shell_type: &str,
    attempt: &str,
) -> Result<bool, ClientError> {
    if let Some(device_id) = info.device_id() {
        let room = format!("device:{user_id}:{device_id}");
        let payload = json!({"task_id": info.task_id, "subtask_id": subtask_id, "execution_attempt_id": attempt});
        if let Err(error) = runtime.emitters().task_cancel(&room, &payload).await {
            tracing::warn!(%error, "task:cancel local delivery failed");
        }
        publish_room_event(
            optional_redis,
            "task:cancel",
            &payload,
            EXECUTOR_NAMESPACE,
            &room,
        )
        .await;
        return Ok(true);
    }
    if shell_type == "Chat" {
        let Some(redis) = optional_redis else {
            return Ok(false);
        };
        return match request_cancellation(redis, subtask_id).await {
            Ok(_) => Ok(true),
            Err(error) => {
                tracing::error!(%error, subtask_id, "SSE cancel flag write failed");
                Ok(false)
            }
        };
    }
    match executor_manager
        .cancel_subtask(info.task_id, subtask_id, info.executor_name.as_deref())
        .await
    {
        Ok(delivered) => Ok(delivered),
        Err(error) => {
            tracing::warn!(%error, subtask_id, "chat:cancel executor-manager request failed");
            Ok(false)
        }
    }
}

/// `on_chat_guide`.
pub(crate) async fn guide(
    lookup: ResourceLookup<'_>,
    task_store: &Arc<dyn TaskStore>,
    runtime: &Arc<SocketRuntime>,
    session: &ChatSession,
    socket_id: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let Some(payload) = GuidePayload::parse(&data) else {
        return Ok(Reply::payload(guide_ack(None, Some("Invalid payload"))));
    };
    if let Some(pending) = expired(session, lookup.redis, runtime, socket_id) {
        return Ok(Reply::payload(pending.await));
    }
    let user_id = session.user_id();
    if user_id == 0 {
        return Ok(Reply::payload(guide_ack(None, Some("Not authenticated"))));
    }
    let status = match guide_authorize(lookup, task_store, session, &payload).await? {
        Ok(status) => status,
        Err(ack) => return Ok(Reply::payload(ack)),
    };
    let (item, inserted) = match enqueue_guidance(lookup.redis, user_id, &payload, &status).await {
        Ok(GuidanceAdmission::Accepted { item, inserted }) => (item, inserted),
        Ok(GuidanceAdmission::Rejected { cancelled }) => {
            return Ok(Reply::payload(json!({
                "guidance_id": null,
                "error": if cancelled { "The turn was cancelled" } else { "No active turn to guide" },
                "code": if cancelled { "turn_cancelled" } else { "no_active_turn" },
            })));
        }
        Err(error) => {
            tracing::error!(?error, "chat:guide enqueue failed");
            return Err(internal_error());
        }
    };
    if inserted {
        emit_guidance_queued(lookup.redis, runtime, payload.task_id, &item).await;
    }
    let guidance_id = item
        .get("guidance_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(Reply::payload(guide_ack(Some(guidance_id), None)))
}

/// `ChatGuidePayload`.
struct GuidePayload {
    task_id: i64,
    subtask_id: i64,
    team_id: i64,
    message: String,
    client_guidance_id: Option<String>,
}

impl GuidePayload {
    fn parse(data: &Value) -> Option<Self> {
        Some(Self {
            task_id: data.get("task_id").and_then(python_integer)?,
            subtask_id: data.get("subtask_id").and_then(python_integer)?,
            team_id: data.get("team_id").and_then(python_integer)?,
            message: data
                .get("message")
                .and_then(Value::as_str)
                .filter(|message| !message.is_empty())?
                .to_string(),
            client_guidance_id: data
                .get("client_guidance_id")
                .and_then(Value::as_str)
                .map(str::to_string),
        })
    }

    fn matches_subtask(&self, row: &MysqlRow) -> bool {
        // The store labels columns with the table name. Read by projection position.
        let task = subtask_column_index("task_id").expect("subtask projection includes task_id");
        let team = subtask_column_index("team_id").expect("subtask projection includes team_id");
        row.get_at::<i64>(task).ok() == Some(self.task_id)
            && row.get_at::<i64>(team).ok() == Some(self.team_id)
    }
}

/// `ChatGuideAck` (`guidance_id`, `error`).
fn guide_ack(guidance_id: Option<String>, error: Option<&str>) -> Value {
    json!({
        "guidance_id": guidance_id.map_or(Value::Null, Value::String),
        "error": error.map_or(Value::Null, |error| Value::String(error.to_string())),
    })
}

/// `on_chat_guide`'s task/team/subtask guards.
async fn guide_authorize(
    lookup: ResourceLookup<'_>,
    task_store: &Arc<dyn TaskStore>,
    session: &ChatSession,
    payload: &GuidePayload,
) -> Result<Result<String, Value>, ClientError> {
    // `on_chat_guide`'s own access branch (`chat_namespace.py:419-420`) answers
    // with `ChatGuideAck(error="Task not found or access denied")`, unlike the
    // shared `{"error": "Access denied"}` used by the other chat events.
    match super::chat_task_join::can_access_task(
        lookup.mysql,
        task_store,
        session.user_id(),
        payload.task_id,
    )
    .await
    {
        Ok(true) => {}
        Ok(false) => {
            return Ok(Err(guide_ack(
                None,
                Some("Task not found or access denied"),
            )));
        }
        Err(error) => {
            tracing::error!(%error, task_id = payload.task_id, "chat:guide access read failed");
            return Err(internal_error());
        }
    }
    let Some(team) =
        crate::responses::create::resolution::team_by_id(lookup.mysql, payload.team_id)
            .await
            .map_err(|error| {
                tracing::error!(%error, "chat:guide team read failed");
                internal_error()
            })?
    else {
        return Ok(Err(guide_ack(None, Some("Team not found"))));
    };
    let shell_type = team_first_bot_shell_type(lookup, &team)
        .await
        .map_err(|error| {
            tracing::warn!(%error, "chat:guide shell resolution failed");
            internal_error()
        })?;
    if shell_type != "Chat" {
        return Ok(Err(guide_ack(
            None,
            Some("Guidance is only supported for Chat Shell tasks"),
        )));
    }
    let subtask = task_store
        .get_subtask(payload.subtask_id)
        .await
        .map_err(|error| {
            tracing::error!(%error, "chat:guide subtask read failed");
            internal_error()
        })?;
    let Some(subtask) = subtask.filter(|row| payload.matches_subtask(row)) else {
        return Ok(Err(guide_ack(None, Some("Subtask not found"))));
    };
    let status = subtask
        .get_at::<String>(subtask_column_index("status").expect("subtask status is projected"))
        .map_err(|error| {
            tracing::error!(%error, "chat:guide subtask status read failed");
            internal_error()
        })?;
    Ok(Ok(status))
}

/// `get_team_first_bot_shell_type`.
async fn team_first_bot_shell_type(
    lookup: ResourceLookup<'_>,
    team: &crate::responses::create::resolution::KindRow,
) -> Result<String, brz_mysql::MysqlError> {
    let members = team
        .json
        .0
        .get("spec")
        .and_then(|spec| spec.get("members"))
        .and_then(Value::as_array);
    let Some(bot_ref) = members
        .and_then(|members| members.first())
        .and_then(|member| member.get("botRef"))
    else {
        return Ok(String::new());
    };
    let Some(bot_name) = bot_ref.get("name").and_then(Value::as_str) else {
        return Ok(String::new());
    };
    let bot_namespace = bot_ref
        .get("namespace")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let statement = format!(
        "SELECT {} \nFROM kinds \nWHERE kinds.kind = 'Bot' AND kinds.name = ? \
         AND kinds.namespace = ? AND kinds.user_id = ? AND kinds.is_active IS true \n LIMIT 1",
        crate::responses::create::resolution::KIND_COLUMNS
    );
    let bot: Option<crate::responses::create::resolution::KindRow> = lookup
        .mysql
        .fetch_optional(statement, (bot_name, bot_namespace, team.user_id))
        .await?;
    let Some(bot) = bot else {
        return Ok(String::new());
    };
    let shell_ref = bot.json.0.get("spec").and_then(|spec| spec.get("shellRef"));
    let Some(shell_ref) = shell_ref else {
        return Ok(String::new());
    };
    let shell_name = shell_ref.get("name").and_then(Value::as_str).unwrap_or("");
    let shell_namespace = shell_ref
        .get("namespace")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let shell = crate::responses::create::shell::resolve_shell(
        lookup.mysql,
        lookup.entity_resolvers,
        lookup.redis,
        team.user_id,
        shell_name,
        shell_namespace,
    )
    .await?;
    Ok(shell
        .and_then(|shell| {
            shell
                .json
                .0
                .get("spec")
                .and_then(|spec| spec.get("shellType").or_else(|| spec.get("runtime")))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default())
}

/// `GuidanceQueue.enqueue` (`chat:guidance:{task_id}:{subtask_id}`).
enum GuidanceAdmission {
    Accepted { item: Value, inserted: bool },
    Rejected { cancelled: bool },
}

async fn enqueue_guidance(
    optional_redis: Option<&RedisService>,
    user_id: i64,
    payload: &GuidePayload,
    status: &str,
) -> Result<GuidanceAdmission, String> {
    let Some(redis) = optional_redis else {
        return Err("Redis unavailable".to_string());
    };
    let guidance_id = payload
        .client_guidance_id
        .clone()
        .unwrap_or_else(|| format!("guidance-{}", uuid_hex()));
    let mut item = Map::new();
    item.insert("task_id".into(), Value::from(payload.task_id));
    item.insert("subtask_id".into(), Value::from(payload.subtask_id));
    item.insert("team_id".into(), Value::from(payload.team_id));
    item.insert("user_id".into(), Value::from(user_id));
    item.insert("guidance_id".into(), Value::String(guidance_id.clone()));
    item.insert("message".into(), Value::String(payload.message.clone()));
    item.insert("created_at".into(), Value::String(utc_isoformat()));
    let item = Value::Object(item);
    let key = crate::chat_guidance::queue_key(payload.task_id, payload.subtask_id);
    let queue_state = crate::chat_guidance::state_key(&key);
    let field = format!("g:{user_id}:{guidance_id}");
    let serialized = python_json_value(&item);
    let ttl = crate::chat_guidance::GUIDANCE_TTL_SECONDS.to_string();
    let turn =
        if status == "CANCELLED" || is_cancelled(redis, &cancel_key(payload.subtask_id)).await {
            "cancelled"
        } else if matches!(status, "PENDING" | "RUNNING") {
            "open"
        } else {
            "closed"
        };
    use brz_redis::Redis as _;
    let outcome: i64 = redis
        .eval(
            "if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return 2 end
             local closed = redis.call('HGET', KEYS[2], 'closed')
             if closed == 'cancelled' or ARGV[4] == 'cancelled' then return 3 end
             if closed or ARGV[4] ~= 'open' then return 0 end
             redis.call('RPUSH', KEYS[1], ARGV[2])
             redis.call('HSET', KEYS[2], ARGV[1], '1')
             redis.call('EXPIRE', KEYS[1], ARGV[3])
             redis.call('EXPIRE', KEYS[2], ARGV[3])
             return 1",
            [key.as_str(), queue_state.as_str()],
            [field.as_str(), serialized.as_str(), ttl.as_str(), turn],
        )
        .await
        .map_err(|error| error.to_string())?;
    Ok(match outcome {
        1 | 2 => GuidanceAdmission::Accepted {
            item,
            inserted: outcome == 1,
        },
        _ => GuidanceAdmission::Rejected {
            cancelled: outcome == 3,
        },
    })
}

/// `self.emit(CHAT_GUIDANCE_QUEUED, item_data, room=f"task:{task_id}")`.
async fn emit_guidance_queued(
    redis: Option<&RedisService>,
    runtime: &Arc<SocketRuntime>,
    task_id: i64,
    item: &Value,
) {
    let room = format!("task:{task_id}");
    if let Err(error) = runtime.emitters().chat_guidance_queued(&room, item).await {
        tracing::warn!(%error, "chat:guidance_queued local delivery failed");
    }
    publish_room_event(
        redis,
        "chat:guidance_queued",
        item,
        crate::socketio::runtime::CHAT_NAMESPACE,
        &room,
    )
    .await;
}

/// Python's lax `int` coercion for JSON scalars.
fn python_integer(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64().or_else(|| {
            number
                .as_f64()
                .filter(|value| value.fract() == 0.0)
                .map(|value| value as i64)
        }),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// `datetime.now().isoformat()` (naive local time).
fn local_isoformat() -> String {
    chrono::Local::now()
        .naive_local()
        .format("%Y-%m-%dT%H:%M:%S%.6f")
        .to_string()
}

/// `datetime.now(timezone.utc).isoformat()`.
fn utc_isoformat() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Micros, false)
}

/// `uuid.uuid4().hex`.
fn uuid_hex() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn guidance_checks_subtask_ownership_with_qualified_column_labels() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as SqlValue};
        use crate::task_store::subtask_by_id_statement;

        let fixture = MysqlRows::start(|_| {
            let mut row = vec![("unused", SqlValue::Null); 23];
            row[2] = ("subtasks_task_id", SqlValue::I64(10));
            row[3] = ("subtasks_team_id", SqlValue::I32(7));
            row
        })
        .await;
        let row: MysqlRow = fixture
            .mysql
            .fetch_optional(subtask_by_id_statement("subtasks"), (20_i64,))
            .await
            .unwrap()
            .unwrap();
        let mut payload = GuidePayload::parse(&json!({
            "task_id": 10,
            "subtask_id": 20,
            "team_id": 7,
            "message": "Use three lines."
        }))
        .unwrap();

        assert!(payload.matches_subtask(&row));
        payload.task_id = 11;
        assert!(!payload.matches_subtask(&row));
        payload.task_id = 10;
        payload.team_id = 8;
        assert!(!payload.matches_subtask(&row));
    }

    #[test]
    fn guidance_ack_keeps_both_keys() {
        assert_eq!(
            guide_ack(Some("g-1".into()), None),
            json!({"guidance_id": "g-1", "error": null})
        );
        assert_eq!(
            guide_ack(None, Some("Team not found")),
            json!({"guidance_id": null, "error": "Team not found"})
        );
    }

    #[test]
    fn utc_isoformat_uses_the_source_offset_shape() {
        let value = utc_isoformat();
        assert!(value.ends_with("+00:00"), "{value}");
        assert_eq!(value.len(), "2026-11-09T05:13:09.614130+00:00".len());
    }

    #[test]
    fn guidance_ids_follow_the_source_prefix() {
        let id = uuid_hex();
        assert_eq!(id.len(), 32);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
