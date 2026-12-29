// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/internal/callback` — unified execution callback.
//!
//! Mirrors `app/api/endpoints/internal/callback.py:handle_callback`. The
//! endpoint is public in the source (its router is mounted without an auth
//! dependency), receives OpenAI Responses API events from executors, persists
//! stream state, publishes to Socket.IO, and forwards to IM channel callbacks.
//!
//! Terminal events run the task-completion subsystem inside the request: the
//! `StatusUpdatingEmitter` collects and persists the final result, cleans the
//! streaming state up and publishes `TaskCompletedEvent`. [`completion`] owns
//! that subsystem; the wrapped emitter's `chat:done` and `task:status` frames
//! are emitted from here, in the source's order.
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
pub(crate) use wegent_channel_streaming::channel;
mod batch;
pub(crate) mod completion;
mod device_dispatch;
pub(crate) mod dingtalk_card;
pub(crate) mod emitter;
pub(crate) use wegent_execution_events::event;
pub(crate) use wegent_execution_events::parser;
pub(crate) mod pipeline;
pub(crate) mod recovery;
pub(crate) use wegent_execution_runtime::session;
pub(crate) use wegent_python_compat::py_json;
mod socketio;
pub(crate) use session::publish_terminal_callback;
pub(crate) use socketio::ProcessLocalEmit;
pub(crate) use socketio::publish_terminal_emit;

pub(crate) use socketio::{
    publish_chat_start, publish_emit_in_room, publish_emit_in_room_skipping, publish_task_created,
};

#[cfg(test)]
mod tests;

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::http_compat::FastApiError;
use crate::responses::dispatch::DispatchResources;
use brz_http_server::StatusCode;
use brz_mysql::MysqlTransaction;
use emitter::StatusUpdatingEmitter;

/// `CallbackRequest` (`app/api/endpoints/internal/callback.py`).
struct CallbackRequest {
    event_type: String,
    task_id: i64,
    subtask_id: i64,
    message_id: Option<i64>,
    executor_name: Option<String>,
    executor_namespace: Option<String>,
    data: Value,
}

/// `CallbackResponse`.
#[derive(Serialize)]
struct CallbackResponse {
    status: String,
    message: Option<String>,
}

impl CallbackResponse {
    fn ok() -> Self {
        Self {
            status: "ok".to_string(),
            message: None,
        }
    }

    fn skipped() -> Self {
        Self {
            status: "ok".to_string(),
            message: Some("Lifecycle event skipped".to_string()),
        }
    }
}

/// `POST /api/internal/callback`.
///
/// The source route is mounted without an auth dependency, so it is public.
#[brz_http_server::post("/api/internal/callback", access = public)]
async fn handle_callback(
    #[inject(dispatch)] state: &Arc<DispatchResources>,
    body: serde_json::Value,
) -> Result<CallbackResponse, FastApiError> {
    let request = parse_request(&body).map_err(validation_error)?;
    match apply_request(state, request).await? {
        Outcome::Lifecycle => Ok(CallbackResponse::skipped()),
        Outcome::Delivered | Outcome::Stale => Ok(CallbackResponse::ok()),
    }
}

enum Outcome {
    Delivered,
    Lifecycle,
    Stale,
}

async fn apply_request(
    state: &Arc<DispatchResources>,
    request: CallbackRequest,
) -> Result<Outcome, FastApiError> {
    let parser = parser::shared();
    let Some(event) = parser
        .parse(
            request.task_id,
            request.subtask_id,
            request.message_id,
            &request.event_type,
            &request.data,
        )
        .map_err(|error| FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, error.0))?
    else {
        return Ok(Outcome::Lifecycle);
    };

    let executor = (
        request.executor_name.as_deref(),
        request.executor_namespace.as_deref(),
    );
    process_event(state, event, executor, CallbackMode::Immediate).await
}

/// Apply one executor event through the shared persistence and notification path.
pub(crate) async fn process_execution_event(
    state: &Arc<DispatchResources>,
    event: event::ExecutionEvent,
    executor_name: Option<&str>,
    executor_namespace: Option<&str>,
) -> Result<(), FastApiError> {
    process_event(
        state,
        event,
        (executor_name, executor_namespace),
        CallbackMode::Immediate,
    )
    .await
    .map(|_| ())
}

pub(crate) async fn process_background_shell_event(
    state: &Arc<DispatchResources>,
    event: event::ExecutionEvent,
    embedded_chat: bool,
) -> Result<(), FastApiError> {
    process_event(
        state,
        event,
        (Some("inprocess-chat"), Some("standalone")),
        if embedded_chat {
            CallbackMode::EmbeddedChat
        } else {
            CallbackMode::Deferred
        },
    )
    .await
    .map(|_| ())
}

/// Queue a locally generated failure so a worker can retry its terminal write.
pub(crate) async fn process_dispatch_failure(
    state: &Arc<DispatchResources>,
    event: event::ExecutionEvent,
) -> Result<(), FastApiError> {
    process_event(state, event, (None, None), CallbackMode::Deferred)
        .await
        .map(|_| ())
}

/// Record a device dispatch failure before consulting MySQL so recovery can
/// re-evaluate the committed outcome if the initial writer read fails.
pub(crate) async fn process_device_dispatch_failure(
    state: &Arc<DispatchResources>,
    task_id: i64,
    subtask_id: i64,
    message_id: Option<i64>,
    message: &str,
    retry_index_write: bool,
) {
    let mut event = event::ExecutionEvent::new(event::EventType::Error, task_id, subtask_id);
    event.message_id = message_id;
    event.error = Some(message.to_owned());
    event.error_code = Some("EXECUTOR_DISPATCH_FAILED".to_owned());
    if let Err(error) = recovery::settle_device_dispatch(state, &event, retry_index_write).await {
        tracing::warn!(%error, task_id, subtask_id, "device dispatch terminal settlement failed");
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CallbackMode {
    Immediate,
    Deferred,
    EmbeddedChat,
}

async fn process_event(
    state: &Arc<DispatchResources>,
    mut event: event::ExecutionEvent,
    executor: (Option<&str>, Option<&str>),
    mode: CallbackMode,
) -> Result<Outcome, FastApiError> {
    let terminal_status = completion::terminal_status(&event.event_type);
    let Some(redis) = state.requests.redis.as_ref() else {
        if terminal_status.is_some() {
            tracing::error!(
                task_id = event.task_id,
                subtask_id = event.subtask_id,
                "terminal callback requires Redis"
            );
            return Err(FastApiError::internal());
        }
        return Ok(Outcome::Delivered);
    };

    prepare_interactive_form_event(&state.interactive_form, &mut event).await;
    let mut emitter = StatusUpdatingEmitter::new(redis.to_owned(), event.task_id, event.subtask_id);
    if terminal_status.is_none()
        && let Err(error) = emitter.emit(&mut event).await
    {
        tracing::warn!(%error, "callback stream emit failed");
    }
    emitter.close().await;

    if let Some(status) = terminal_status {
        let event = &mut event;
        return completion::with_delivery_lock(
            redis,
            event.subtask_id,
            completion::Delivery::Callback,
            FastApiError::internal,
            move || deliver_terminal_callback(state, redis, event, status, executor, mode),
        )
        .await
        .map(|published| {
            if published {
                Outcome::Delivered
            } else {
                Outcome::Stale
            }
        });
    }

    if let Err(error) = session::publish_callback_event(redis, event.subtask_id, &event).await {
        tracing::warn!(%error, "callback channel publish failed");
    }
    dingtalk_card::forward_execution_event(&state.requests.mysql, redis, &event).await;
    Ok(Outcome::Delivered)
}

fn deliver_terminal_callback<'a>(
    state: &'a Arc<DispatchResources>,
    redis: &'a RedisService,
    event: &'a mut event::ExecutionEvent,
    status: &'a str,
    executor: (Option<&'a str>, Option<&'a str>),
    mode: CallbackMode,
) -> futures_util::future::BoxFuture<'a, Result<bool, FastApiError>> {
    // Recovery and live delivery use the same boxed operation under the delivery lock.
    Box::pin(deliver_terminal(
        state, redis, event, status, executor, mode,
    ))
}

async fn deliver_terminal(
    state: &Arc<DispatchResources>,
    redis: &RedisService,
    event: &mut event::ExecutionEvent,
    status: &str,
    executor: (Option<&str>, Option<&str>),
    mode: CallbackMode,
) -> Result<bool, FastApiError> {
    let defer_advance = mode != CallbackMode::Immediate;
    let pending_event = defer_advance.then(|| {
        let mut saved = event.to_value();
        saved["executor_name"] = json!(executor.0);
        saved["executor_namespace"] = json!(executor.1);
        if mode == CallbackMode::EmbeddedChat {
            saved[recovery::EMBEDDED_CHAT] = json!(true);
        }
        saved
    });
    recovery::track(
        state.recovery_mode,
        redis,
        event.task_id,
        event.subtask_id,
        pending_event.as_ref(),
    )
    .await
    .map_err(|error| {
        tracing::warn!(%error, "could not index pending terminal delivery");
        FastApiError::internal()
    })?;
    let mut source = event.to_value();
    // The committed result is replayed from the subtask row.
    source["result"] = Value::Null;
    source["content"] = Value::String(String::new());
    let ctx = state.hooks.completion(redis);
    let completion = completion::complete_with_delivery(
        &ctx,
        event,
        status,
        executor.0,
        executor.1,
        completion::Delivery::Callback,
        Some(&source),
    )
    .await
    .map_err(|_| FastApiError::internal())?;
    let Some(completion::TerminalCompletion {
        result: final_result,
        guidance,
        user_id,
        mut task,
        replay_error,
        replay_source,
    }) = completion
    else {
        if mode == CallbackMode::EmbeddedChat {
            return close_project_chat_stream(
                &state.requests.mysql,
                &state.requests.task_store,
                &state.recovery_mode,
                redis,
                event,
            )
            .await
            .map(|published| published.unwrap_or(false));
        }
        return Ok(false);
    };
    if let Some(source) = replay_source {
        *event = event::ExecutionEvent::from_value(&source);
    }
    // `_update_task_status_sync` only schedules the next turn when
    // `get_auto_advance_info` produced an intent; every other completion,
    // including a non-pipeline team, stops after persisting its status.
    let advance = if task.auto_advance {
        state
            .requests
            .task_store
            .advance_pipeline_stage(&state.requests.mysql, event.task_id, event.subtask_id)
            .await
            .map_err(|error| {
                tracing::error!(%error, "pipeline advancement failed");
                FastApiError::internal()
            })?
    } else {
        None
    };
    if task.auto_advance
        && advance.is_none()
        && let Some(current) = pipeline::settle_unavailable_advance(
            &state.requests.mysql,
            state.requests.redis.as_ref(),
            &state.requests.task_store,
            event.task_id,
            event.subtask_id,
        )
        .await?
    {
        if current.auto_advance {
            // An existing RUNNING child can still deliver its terminal receipt.
            return Ok(false);
        }
        task = current;
    }
    if let Some(error) = replay_error {
        event.error = error;
    }
    let result = final_result.unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()));
    event.result = Some(result.clone());
    // `websocket.py:_load_context_briefs`: the DONE branch loads the
    // completed subtask's committed briefs before `emit_chat_done`; the
    // error/cancelled branches carry no `contexts` field.
    let contexts = if status == "COMPLETED" {
        match crate::responses::create::contexts::context_briefs(
            &state.requests.mysql,
            event.subtask_id,
        )
        .await
        {
            Ok(briefs) => Some(briefs),
            Err(error) => {
                tracing::warn!(%error, "chat:done context briefs load failed");
                None
            }
        }
    } else {
        None
    };
    // `WebSocketResultEmitter.emit`'s terminal branch: the event's frame
    // (`chat:done` / `chat:error` / `chat:cancelled`) then `task:status`.
    emitter::emit_terminal_frames_once(
        redis,
        event,
        user_id,
        &result,
        &task,
        contexts.as_ref(),
        None,
        guidance,
    )
    .await
    .map_err(|error| {
        tracing::warn!(%error, "callback terminal frames failed");
        FastApiError::internal()
    })?;
    let has_pending_execution = advance.is_some();
    if let Some(advance) = advance {
        if defer_advance {
            // The recovery worker waits for admission outside the SSE consumer pool.
            return Ok(false);
        }
        Box::pin(pipeline::dispatch_next(state, advance)).await?;
    }

    let published = session::publish_terminal_callback(redis, event, None)
        .await
        .map_err(|error| {
            tracing::warn!(%error, "terminal callback channel publish failed");
            FastApiError::internal()
        })?;
    completion::acknowledge_delivery(
        &ctx.storage(),
        event.task_id,
        event.subtask_id,
        completion::Delivery::Callback,
    )
    .await
    .map_err(|error| {
        tracing::warn!(%error, "terminal callback delivery acknowledgement failed");
        FastApiError::internal()
    })?;

    if !has_pending_execution
        && let Err(error) =
            recovery::retire(state.recovery_mode, redis, event.task_id, event.subtask_id).await
    {
        tracing::warn!(%error, "could not retire terminal delivery from recovery index");
    }
    Ok(published)
}

/// A stopped embedded Chat can no longer write a terminal result once project
/// deletion owns the task. Its subscribed stream still needs a terminal frame.
pub(crate) async fn close_project_chat_stream(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    recovery_mode: &crate::internal_callback::recovery::RecoveryMode,
    redis: &RedisService,
    event: &event::ExecutionEvent,
) -> Result<Option<bool>, FastApiError> {
    let task_id = event.task_id;
    let (task_table, _) =
        completion::resolve_tables(Some(task_store.as_ref()), tables(task_store), task_id)
            .await
            .map_err(|_| FastApiError::internal())?;
    let task_state: Option<i64> = mysql
        .route(crate::task_routing::ByTaskId(task_id as u64))
        .with_transaction(async |tx| {
            tx.fetch_optional(
                format!("SELECT is_active FROM {task_table} WHERE id=? AND kind='Task'"),
                (task_id,),
            )
            .await
        })
        .await
        .map_err(|_| FastApiError::internal())?;
    if !matches!(task_state, Some(0 | 4)) {
        return Ok(None);
    }

    let mut cancelled =
        event::ExecutionEvent::new(event::EventType::Cancelled, event.task_id, event.subtask_id);
    cancelled.message_id = event.message_id;
    let published = session::publish_terminal_callback(redis, &cancelled, None)
        .await
        .map_err(|_| FastApiError::internal())?;
    if let Err(error) = recovery::retire(*recovery_mode, redis, task_id, event.subtask_id).await {
        tracing::warn!(%error, task_id, "could not retire stopped Chat delivery");
    }
    Ok(Some(published))
}

pub(crate) async fn prepare_interactive_form_event(
    registry: &crate::InteractiveFormRegistry,
    event: &mut event::ExecutionEvent,
) {
    if event.event_type != "tool_result"
        || !event
            .tool_name
            .as_deref()
            .unwrap_or_default()
            .contains("interactive_form_question")
    {
        return;
    }
    if let Some(payload) = registry
        .render_payload_from_tool_input(event.task_id, event.subtask_id, event.tool_input.as_ref())
        .await
    {
        event.data.insert("render_payload".into(), payload);
    }
}

/// The deployment's task/subtask table templates.
pub(crate) fn tables(task_store: &Arc<dyn TaskStore>) -> completion::Tables {
    let templates = task_store.table_templates();
    completion::Tables {
        tasks: templates.tasks,
        subtasks: templates.subtasks,
    }
}

/// Validate the request like the source's `CallbackRequest` pydantic model.
fn parse_request(body: &Value) -> Result<CallbackRequest, Vec<Value>> {
    let Some(object) = body.as_object() else {
        return Err(vec![json!({
            "type": "model_attributes_type",
            "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from",
            "input": body,
        })]);
    };

    let mut errors: Vec<Value> = Vec::new();
    let event_type = required_string(object, "event_type", &mut errors);
    let task_id = required_int(object, "task_id", &mut errors);
    let subtask_id = required_int(object, "subtask_id", &mut errors);
    let message_id = optional_int(object, "message_id", &mut errors);
    let executor_name = optional_string(object, "executor_name", &mut errors);
    let executor_namespace = optional_string(object, "executor_namespace", &mut errors);
    if !errors.is_empty() {
        return Err(errors);
    }
    let data = match object.get("data") {
        Some(Value::Object(_)) | None => object.get("data").cloned().unwrap_or_else(|| json!({})),
        Some(other) => {
            return Err(vec![json!({
                "type": "dict_type",
                "loc": ["body", "data"],
                "msg": "Input should be a valid dictionary",
                "input": other,
            })]);
        }
    };

    Ok(CallbackRequest {
        event_type: event_type.expect("validated"),
        task_id: task_id.expect("validated"),
        subtask_id: subtask_id.expect("validated"),
        message_id,
        executor_name,
        executor_namespace,
        data,
    })
}

fn optional_string(
    object: &Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match object.get(field) {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(other) => {
            errors.push(json!({
                "type": "string_type",
                "loc": ["body", field],
                "msg": "Input should be a valid string",
                "input": other,
            }));
            None
        }
    }
}

fn required_string(
    object: &Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<String> {
    match object.get(field) {
        Some(Value::String(text)) => Some(text.clone()),
        Some(other) => {
            errors.push(json!({
                "type": "string_type",
                "loc": ["body", field],
                "msg": "Input should be a valid string",
                "input": other,
            }));
            None
        }
        None => {
            errors.push(json!({
                "type": "missing",
                "loc": ["body", field],
                "msg": "Field required",
                "input": Value::Object(object.clone()),
            }));
            None
        }
    }
}

fn required_int(object: &Map<String, Value>, field: &str, errors: &mut Vec<Value>) -> Option<i64> {
    match object.get(field) {
        Some(value) => match coerce_int(value) {
            Some(number) => Some(number),
            None => {
                errors.push(json!({
                    "type": "int_parsing",
                    "loc": ["body", field],
                    "msg": "Input should be a valid integer, unable to parse string as an integer",
                    "input": value,
                }));
                None
            }
        },
        None => {
            errors.push(json!({
                "type": "missing",
                "loc": ["body", field],
                "msg": "Field required",
                "input": Value::Object(object.clone()),
            }));
            None
        }
    }
}

fn optional_int(object: &Map<String, Value>, field: &str, errors: &mut Vec<Value>) -> Option<i64> {
    match object.get(field) {
        None | Some(Value::Null) => None,
        Some(value) => coerce_int(value).or_else(|| {
            errors.push(json!({
                "type": "int_parsing",
                "loc": ["body", field],
                "msg": "Input should be a valid integer",
                "input": value,
            }));
            None
        }),
    }
}

fn coerce_int(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn validation_error(detail: Vec<Value>) -> FastApiError {
    FastApiError::validation(detail)
}
