// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/local-executor` `runtime:event`: relay live events and project durable activity
//! in independent receive order on each device connection.
//!
//! Source: `app/api/ws/device_namespace.py::on_runtime_event` ->
//! `_forward_runtime_event`, plus `_project_chat_runtime_event_sync` and the
//! `loop_item_execution_service`/`project_chat_service` projection it calls,
//! `app/services/wework_api/events.py::publish_runtime_event` and
//! `LocalTaskResponsesHandler.forward_runtime_event_to_channels`.
//!
//! A native Runtime event has no callback: the executor sends the envelope and
//! the relay answers nothing. Everything observable happens through the
//! database writes and the Redis publishes.

use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::{Map, Value, json};
use sha2::{Digest as _, Sha256};
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use crate::json_compat::{
    python_json_compact, python_json_value, python_str, python_strip, python_truthy,
};
use crate::socketio::device_lifecycle::publish_room_event;
use crate::socketio::runtime::SocketRuntime;
use crate::socketio::runtime_event_order::{RuntimeEventOrder, Turn};
use crate::socketio::runtime_projection::{self, Projected, RuntimeIdentity};

pub use wegent_socket_adapter::{
    PROJECT_CHAT_AGENT_CHUNK_EVENT, PROJECT_CHAT_CREATED_EVENT, RUNTIME_EVENT, RUNTIME_NAMESPACE,
    runtime_user_room,
};

/// `app.services.wework_api.events.channel` prefix.
const LIVE_CHANNEL_PREFIX: &str = "wework-api:live:";
/// `RUNTIME_TERMINAL_EVENT_TYPES`: the only event names that settle a turn.
pub const TERMINAL_EVENT_TYPES: [&str; 4] = [
    "response.completed",
    "response.failed",
    "response.incomplete",
    "error",
];

/// `on_runtime_event`'s reply when the connection has no device session.
#[must_use]
pub fn unauthenticated() -> Value {
    json!({"error": "Device not authenticated"})
}

/// `on_runtime_event`'s reply for a non-mapping event.
#[must_use]
pub fn invalid_payload() -> Value {
    json!({"error": "Invalid runtime event payload"})
}

/// `_forward_runtime_event`'s success reply.
fn accepted() -> Value {
    json!({"success": true})
}

/// `project_chat_room(project_id, task_id)`.
#[must_use]
pub fn project_chat_room(project_id: &str, task_id: Option<&str>) -> String {
    match task_id.filter(|value| !value.is_empty()) {
        Some(task_id) => format!("wework-project-chat:task:{project_id}:{task_id}"),
        None => format!("wework-project-chat:project:{project_id}"),
    }
}

/// `app.services.wework_api.events.channel`: the per-Task live fanout channel.
#[must_use]
pub fn live_channel(user_id: i64, device_id: &str, task_id: &str) -> String {
    let identity = python_json_compact(&json!([user_id, device_id, task_id]));
    let digest = Sha256::digest(identity.as_bytes());
    let hex = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("{LIVE_CHANNEL_PREFIX}{hex}")
}

/// `_forward_runtime_event`'s envelope: the client mapping with `payload`
/// replaced by its nested mapping plus the logical device identity.
#[must_use]
fn working_envelope(mut envelope: Map<String, Value>, logical_device_id: &str) -> Value {
    envelope.remove("appRemoteTaskAccessEnabled");
    let mut event = Value::Object(envelope);
    if !event["payload"].is_object() {
        event["payload"] = json!({});
    }
    set_device(&mut event, logical_device_id);
    event
}

fn set_device(event: &mut Value, device_id: &str) {
    event["payload"]["deviceId"] = Value::String(device_id.into());
    event["payload"]["device_id"] = Value::String(device_id.into());
}

#[path = "device_platform_mirror.rs"]
mod platform_projection;
use platform_projection::MirrorCache;
pub(super) use platform_projection::platform_mirror;

// Socket.IO's binary placeholder visitor borrows the first key of every map.
// Lifecycle events include task snapshots whose escaped keys require owned strings.
pub(super) struct RuntimeFrame(pub Value);

impl<'de> serde::Deserialize<'de> for RuntimeFrame {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let raw = <&serde_json::value::RawValue>::deserialize(input)?;
        serde_json::from_str(raw.get())
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

/// One stream per socket. The same handler carries its frame through both
/// stages, so slow projections need neither detached work nor a payload copy.
#[derive(Default)]
pub(super) struct EventStream {
    delivery: RuntimeEventOrder<()>,
    effects: RuntimeEventOrder<()>,
    mirrors: MirrorCache,
}

pub(super) struct EventTurn {
    delivery: Turn<()>,
    stream: Arc<EventStream>,
}

impl EventStream {
    pub(super) fn enter(self: &Arc<Self>) -> EventTurn {
        EventTurn {
            delivery: self.delivery.enter(&()),
            stream: Arc::clone(self),
        }
    }
}

pub(super) const ROLE_RESULT_READY_EVENT: &str = "runtime.stand_in.role_task.result_ready";

pub(super) async fn forward_role_result_ready(
    services: wegent_runtime_work::RuntimeRequestServices<'_>,
    session: &super::session::SessionSnapshot,
    data: &Map<String, Value>,
) {
    let Some(device) = session.device.device_id.as_deref() else {
        return;
    };
    let logical_device = session
        .device
        .logical_device_id
        .as_deref()
        .unwrap_or(device);
    let payload = data.get("payload").unwrap_or(&Value::Null);
    if let (Some(source), Some(task), Some(attempt)) = (
        payload["sourceRoute"].as_str(),
        payload["taskId"].as_str(),
        payload["attempt"].as_u64(),
    ) && device != source
        && logical_device != source
        && session.user_id > 0
        && payload["userId"].as_i64() == Some(session.user_id)
    {
        // A missing hint does not affect the persisted result or its polling recovery.
        wegent_runtime_work::relay_role_result_ready(
            &services,
            session.user_id,
            [device, logical_device],
            source,
            task,
            attempt,
        )
        .await;
    }
}

/// Storage and notification dependencies for runtime events and task snapshots.
#[derive(Clone, Copy)]
pub(crate) struct Projection<'a> {
    pub mysql: &'a MysqlService,
    pub redis: Option<&'a RedisService>,
    pub task_store: &'a std::sync::Arc<dyn TaskStore>,
    pub recipient: Option<&'a dyn IssueImRecipientResolver>,
}

/// Personal delivery is authorized independently of project activity. Restricted
/// devices still need a project message before they can relay anything.
pub(super) async fn forward(
    projection: Projection<'_>,
    runtime: &Arc<SocketRuntime>,
    session: &super::session::SessionSnapshot,
    data: Map<String, Value>,
    EventTurn { delivery, stream }: EventTurn,
) -> Result<Value, crate::BoxError> {
    delivery.wait().await;
    let user_id = session.user_id;
    let device_id = session
        .device
        .device_id
        .as_deref()
        .expect("registered device");
    let logical_device_id = session
        .device
        .logical_device_id
        .as_deref()
        .unwrap_or(device_id);
    let is_app = session.device.device_type == Some(super::device::DeviceType::App);
    let personal_allowed = wegent_runtime_work::personal_events_allowed(
        is_app,
        data.get("appRemoteTaskAccessEnabled"),
    );
    let envelope = working_envelope(data, logical_device_id);
    log_terminal_relay(&envelope, user_id, device_id, "received");
    let cache = envelope["event"]
        .as_str()
        .filter(|event| event.ends_with(".delta"))
        .map(|_| &stream.mirrors);
    let mirror =
        platform_mirror(projection.task_store, session, &envelope["payload"], cache).await?;

    // Reserve the projection position before handing live delivery to the
    // next frame. Both stages keep socket order even if a database read stalls.
    let effects = stream.effects.enter(&());
    let identity = RuntimeIdentity::parse(&envelope);
    let project = async {
        effects.wait().await;
        let Some(identity) = identity.as_ref().filter(|_| !mirror) else {
            return Ok(false);
        };
        project_event(projection, runtime, user_id, device_id, identity).await
    };
    let relay = async {
        let app_route = (is_app && device_id != logical_device_id).then(|| {
            let mut event = envelope.clone();
            set_device(&mut event, device_id);
            event
        });
        let event = app_route.as_ref().unwrap_or(&envelope);
        relay_runtime_event(projection.redis, runtime, user_id, event).await;
        if personal_allowed {
            publish_live(projection.redis, user_id, device_id, event).await;
        }
    };
    // A terminal notification can cause a client to start the next activity.
    // Commit the preceding activity before making that transition visible.
    let terminal = identity
        .as_ref()
        .is_some_and(RuntimeIdentity::settles_execution);
    if personal_allowed && !terminal {
        relay.await;
        drop(delivery);
        project.await?;
    } else {
        let project_message = project.await?;
        if personal_allowed || project_message {
            relay.await;
        }
        drop(delivery);
    }
    // Keep the effects turn through IM delivery, without delaying live progress.
    let mut reply = accepted();
    if !mirror {
        if let Some(receipt) = forward_channel_event(
            projection.mysql,
            projection.redis,
            logical_device_id,
            &envelope,
        )
        .await
        {
            reply["standInMessagesSent"] = json!([receipt]);
            reply["userId"] = json!(user_id);
        }
        notify_runtime_event(
            projection.mysql,
            projection.redis,
            user_id,
            logical_device_id,
            &envelope,
        )
        .await;
    }
    log_terminal_relay(&envelope, user_id, device_id, "forwarded");
    Ok(reply)
}

async fn project_event(
    projection: Projection<'_>,
    runtime: &Arc<SocketRuntime>,
    user_id: i64,
    device_id: &str,
    identity: &RuntimeIdentity<'_>,
) -> Result<bool, crate::BoxError> {
    let Projection {
        mysql,
        redis,
        recipient,
        ..
    } = projection;
    if let Some(projected) = runtime_projection::project(
        mysql, redis, recipient, runtime, user_id, device_id, identity,
    )
    .await?
    {
        let project_message = python_truthy(&projected.message);
        if let Some((activity, allow_review)) = &projected.terminal_activity {
            match crate::background_jobs::robot::project_runtime_completion(
                mysql,
                activity,
                *allow_review,
            )
            .await
            {
                Ok(true) => {
                    super::project_chat_snapshot::publish_item_change(
                        mysql,
                        redis,
                        runtime,
                        &activity.task_id,
                        0,
                    )
                    .await;
                }
                Ok(false) => {}
                Err(error) => tracing::warn!(
                    %error,
                    item_id = activity.task_id,
                    "Runtime activity completion projection failed"
                ),
            }
        }
        emit_project_chat(redis, runtime, &projected).await;
        return Ok(project_message);
    }
    Ok(false)
}

async fn relay_runtime_event(
    redis: Option<&RedisService>,
    runtime: &std::sync::Arc<SocketRuntime>,
    user_id: i64,
    envelope: &Value,
) {
    // `sio.emit` delivers to local sockets first (`_handle_emit`) and then
    // publishes through the Redis adapter.
    if let Err(error) = runtime.emitters().runtime_event(user_id, envelope).await {
        tracing::warn!(%error, user_id, "runtime:event local delivery failed");
    }
    publish_room_event(
        redis,
        RUNTIME_EVENT,
        envelope,
        RUNTIME_NAMESPACE,
        &runtime_user_room(user_id),
    )
    .await;
}

fn log_terminal_relay(envelope: &Value, user_id: i64, device_id: &str, phase: &str) {
    let Some(event) = envelope["event"]
        .as_str()
        .filter(|event| TERMINAL_EVENT_TYPES.contains(event))
    else {
        return;
    };
    tracing::info!(
        user_id,
        device_id,
        event,
        phase,
        task_id = envelope["payload"]["taskId"].as_str().unwrap_or_default(),
        event_seq = envelope["payload"]["eventSeq"].as_u64(),
        "runtime terminal relay"
    );
}

/// `sio.emit(PROJECT_CHAT_* , message, room=project_chat_room(...))`.
pub(super) async fn emit_project_chat(
    redis: Option<&RedisService>,
    runtime: &SocketRuntime,
    projected: &Projected,
) {
    let shared = super::project_chat_messages::shared_message_payload(&projected.message);
    let message = &shared;
    let project_id = message
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let task_id = message.get("taskId").and_then(Value::as_str);
    let room = project_chat_room(project_id, task_id);
    let event = if projected.delta {
        PROJECT_CHAT_AGENT_CHUNK_EVENT
    } else {
        PROJECT_CHAT_CREATED_EVENT
    };
    if let Err(error) = runtime
        .emitters()
        .project_chat_message(&room, projected.delta, message)
        .await
    {
        tracing::warn!(%error, room, "project chat local delivery failed");
    }
    publish_room_event(redis, event, message, RUNTIME_NAMESPACE, &room).await;
}

/// `publish_runtime_event`: the Task-addressed live channel publish.
async fn publish_live(
    optional_redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
    envelope: &Value,
) {
    let payload = envelope.get("payload").unwrap_or(&Value::Null);
    let task_id = truthy_task_id(payload.get("taskId")).or_else(|| {
        payload
            .get("data")
            .and_then(|data| data.get("taskId"))
            .and_then(|value| truthy_task_id(Some(value)))
    });
    let Some(task_id) = task_id else {
        return;
    };
    let Some(redis) = optional_redis else {
        return;
    };
    use brz_redis::Redis as _;
    let channel = live_channel(user_id, device_id, &task_id);
    let message = python_json_value(envelope);
    if let Err(error) = redis.publish(channel.as_str(), message).await {
        tracing::error!(%error, user_id, channel, "Runtime live publish failed");
    }
}

/// `payload.get("taskId") or ...` followed by `str(task_id)`.
/// Python truthiness decides both the `or` fallback and the publish: `0`,
/// `0.0`, `False`, `""` and `None` neither publish on their own nor block the
/// `data.taskId` fallback.
fn truthy_task_id(value: Option<&Value>) -> Option<String> {
    value.filter(|value| python_truthy(value)).map(python_str)
}

/// `LocalTaskResponsesHandler.forward_runtime_event_to_channels`: IM channel
/// callbacks only, and only for an `im` source envelope.
async fn forward_channel_event(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    device_id: &str,
    envelope: &Value,
) -> Option<Value> {
    use super::device_responses::{
        forward_local_task_callbacks, local_execution_event, runtime_subtask_id,
    };
    use crate::internal_callback::event::{EventType, ExecutionEvent};

    let payload = envelope.get("payload")?.as_object()?;
    let source = payload.get("source");
    if source.is_none_or(|source| source.get("source").and_then(Value::as_str) != Some("im")) {
        return None;
    }
    let task_id = stripped_field(payload, "taskId");
    let event_type = stripped_field(payload, "event_type");
    if task_id.is_empty() || event_type.is_empty() {
        return None;
    }
    let subtask_id = runtime_subtask_id(payload, device_id, &task_id);
    let event_data = payload
        .get("data")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let event = if let Some(terminal) = terminal_event(&event_type, &event_data) {
        let kind = match terminal.status {
            "COMPLETED" => EventType::Done,
            "CANCELLED" => EventType::Cancelled,
            _ => EventType::Error,
        };
        let mut event = ExecutionEvent::new(kind, 0, subtask_id);
        if terminal.status == "COMPLETED" {
            event.result = Some(terminal.result);
        } else {
            event.error = Some(terminal.content);
        }
        event
    } else {
        match local_execution_event(&event_type, &Value::Object(event_data), subtask_id, None) {
            Ok(Some(event)) => event,
            Ok(None) => return None,
            Err(_) => {
                tracing::warn!(event_type, "Invalid IM Runtime execution event");
                return None;
            }
        }
    };
    let sent =
        forward_local_task_callbacks(mysql, redis, device_id, &task_id, source, &event).await;
    let source = source?;
    if !sent || source["stand_in"] != true {
        return None;
    }
    Some(json!({"channel":source["channel_type"],"id":source["callback_id"].as_str()?}))
}

/// Notify task updates and schedule business questions outside the ordered event turn.
async fn notify_runtime_event(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    user_id: i64,
    device_id: &str,
    envelope: &Value,
) {
    let Some(payload) = envelope.get("payload").and_then(Value::as_object) else {
        return;
    };
    if is_stand_in_memory_review(payload) {
        return;
    }
    if runtime_questions::question(payload).is_some() {
        let mysql = mysql.clone();
        let redis = redis.cloned();
        let device_id = device_id.to_owned();
        let payload = payload.clone();
        // Provider retries must not hold the connection's ordered event turn.
        tokio::spawn(async move {
            if let Err(error) =
                runtime_questions::deliver(&mysql, redis.as_ref(), user_id, &device_id, &payload)
                    .await
            {
                tracing::warn!(%error, user_id, device_id, "Runtime question IM delivery failed");
            }
        });
        return;
    }
    let Some(plan) = notification_plan(user_id, device_id, payload) else {
        return;
    };
    if let Err(error) =
        runtime_im_notification::deliver(mysql, redis, user_id, device_id, payload, &plan).await
    {
        tracing::warn!(%error, user_id, device_id, local_task_id = plan.local_task_id,
            event_type = plan.event_type, "Runtime event IM delivery failed");
    }
}

#[path = "device_runtime_im_notification.rs"]
mod runtime_im_notification;

#[path = "device_runtime_questions.rs"]
mod runtime_questions;

fn is_stand_in_memory_review(payload: &Map<String, Value>) -> bool {
    if payload.get("conversationContext").and_then(Value::as_str) == Some("stand_in_memory_review")
    {
        return true;
    }
    // Older executors include the persisted task origin in terminal snapshots.
    let origin = payload
        .get("data")
        .and_then(|data| data.pointer("/task/runtimeHandle/origin"))
        .unwrap_or(&Value::Null);
    origin["type"] == "stand_in_schedule" && origin["memoryReview"] == true
}

/// `RUNTIME_VALUE_ORIGINS`: the `valueOrigin` values the runtime terminal event
/// keeps.
const RUNTIME_VALUE_ORIGINS: [&str; 3] = ["final", "process_fallback", "empty"];

/// The terminal event `_notify_runtime_event` is about to notify for.
#[derive(Debug, PartialEq, Eq)]
struct NotificationPlan {
    local_task_id: String,
    event_type: String,
    status: &'static str,
    content: String,
    waiting_for_user_input: bool,
}

/// `_notify_runtime_event`'s guards, in source order: a non-`im` source, a
/// non-empty `taskId`, a terminal `event_type`, a terminal event, and a reply
/// that is neither empty nor merely waiting for user input. Anything else
/// issues no IM notification — and therefore no settings read.
fn notification_plan(
    user_id: i64,
    device_id: &str,
    payload: &Map<String, Value>,
) -> Option<NotificationPlan> {
    if payload
        .get("source")
        .and_then(Value::as_object)
        .and_then(|source| source.get("source"))
        .and_then(Value::as_str)
        == Some("im")
    {
        return None;
    }

    let local_task_id = stripped_field(payload, "taskId");
    let event_type = stripped_field(payload, "event_type");
    if local_task_id.is_empty()
        || event_type.is_empty()
        || !TERMINAL_EVENT_TYPES.contains(&event_type.as_str())
    {
        return None;
    }

    let event_data = payload
        .get("data")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let event = terminal_event(&event_type, &event_data)?;
    let waiting_for_user_input = waits_for_user_input(&event_data, payload, &event.result);
    if event.status == "COMPLETED"
        && python_strip(&event.content).is_empty()
        && !waiting_for_user_input
    {
        tracing::info!(
            user_id,
            device_id,
            local_task_id,
            event_type,
            "Skipped empty Runtime reply"
        );
        return None;
    }

    Some(NotificationPlan {
        local_task_id,
        event_type,
        status: event.status,
        content: event.content,
        waiting_for_user_input,
    })
}

/// `str(payload.get(key) or "").strip()`.
fn stripped_field(payload: &Map<String, Value>, key: &str) -> String {
    payload
        .get(key)
        .filter(|value| python_truthy(value))
        .map(python_str)
        .map(|value| python_strip(&value))
        .unwrap_or_default()
}

/// The subset of `ExecutionEvent` `_notify_runtime_event` reads: the terminal
/// status, the reply text, and the result mapping `_waits_for_user_input`
/// scans.
#[derive(Debug)]
struct TerminalEvent {
    status: &'static str,
    content: String,
    result: Value,
}

/// `runtime_terminal_event(...) or self.execution_event(...)`.
fn terminal_event(event_type: &str, event_data: &Map<String, Value>) -> Option<TerminalEvent> {
    match event_type {
        "response.completed" => Some(completed_event(event_data)),
        "response.failed" => Some(error_event(event_data, "FAILED")),
        "response.incomplete" => Some(error_event(event_data, "CANCELLED")),
        // `runtime_terminal_event` declines a bare `error`; the shared parser
        // then builds an ERROR event from `data.message`.
        "error" => Some(TerminalEvent {
            status: "FAILED",
            content: match event_data.get("message") {
                Some(value) if python_truthy(value) => python_str(value),
                Some(_) => String::new(),
                None => "Unknown error".to_owned(),
            },
            result: Value::Object(Map::new()),
        }),
        _ => None,
    }
}

/// `runtime_terminal_event` for `response.completed`, falling back to the
/// shared parser's `response.completed` branch when `data.value` is absent.
fn completed_event(event_data: &Map<String, Value>) -> TerminalEvent {
    if event_data.contains_key("value") {
        let value = event_data
            .get("value")
            .filter(|value| python_truthy(value))
            .map(python_str)
            .unwrap_or_default();
        let mut result = Map::new();
        result.insert("value".into(), Value::String(value.clone()));
        if let Some(origin) = event_data.get("valueOrigin").and_then(Value::as_str)
            && RUNTIME_VALUE_ORIGINS.contains(&origin)
        {
            result.insert("value_origin".into(), Value::String(origin.to_owned()));
        }
        for field in ["stop_reason", "silent_exit", "silent_exit_reason"] {
            if let Some(field_value) = event_data.get(field) {
                result.insert(field.to_owned(), field_value.clone());
            }
        }
        return TerminalEvent {
            status: "COMPLETED",
            content: value,
            result: Value::Object(result),
        };
    }

    // `execution_event` -> `ResponsesAPIEventParser.parse`:
    // `extract_completed_result(data.get("response", {}))`.
    let result = completed_response_result(event_data.get("response").and_then(Value::as_object));
    let content = result
        .get("value")
        .filter(|value| python_truthy(value))
        .map(python_str)
        .unwrap_or_default();
    TerminalEvent {
        status: "COMPLETED",
        content,
        result: Value::Object(result),
    }
}

/// The `extract_completed_result` fields this path reads: the concatenated
/// output text and the waiting marker.
fn completed_response_result(response: Option<&Map<String, Value>>) -> Map<String, Value> {
    let mut value = String::new();
    if let Some(output) = response
        .and_then(|response| response.get("output"))
        .and_then(Value::as_array)
    {
        for item in output {
            let Some(content) = item
                .as_object()
                .and_then(|item| item.get("content"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for block in content {
                let Some(block) = block.as_object() else {
                    continue;
                };
                let Some(text) = block.get("text").and_then(Value::as_str) else {
                    continue;
                };
                if text.is_empty() {
                    continue;
                }
                let included = match block.get("type") {
                    None | Some(Value::Null) => true,
                    Some(Value::String(kind)) => kind == "output_text" || kind == "text",
                    Some(_) => false,
                };
                if included {
                    value.push_str(text);
                }
            }
        }
    }

    let mut result = Map::new();
    result.insert("value".into(), Value::String(value));
    if let Some(reason) = response.and_then(|response| response.get("silent_exit_reason")) {
        result.insert("silent_exit_reason".into(), reason.clone());
    }
    result
}

/// `runtime_terminal_event` for `response.failed` / `response.incomplete`:
/// `event.error` is the nested error message, or the Responses API response's
/// error message.
fn error_event(event_data: &Map<String, Value>, status: &'static str) -> TerminalEvent {
    let error = match event_data.get("error") {
        Some(error) if error.is_object() => Some(error),
        _ => event_data
            .get("response")
            .and_then(Value::as_object)
            .and_then(|response| response.get("error")),
    };
    let content = error
        .and_then(Value::as_object)
        .and_then(|error| error.get("message"))
        .filter(|message| python_truthy(message))
        .map(python_str)
        .unwrap_or_default();
    TerminalEvent {
        status,
        content,
        result: Value::Object(Map::new()),
    }
}

/// `_waits_for_user_input(*payloads)`: any mapping — the event data, the
/// envelope payload, or the parsed result — carrying the marker directly or
/// under its nested `response`.
fn waits_for_user_input(
    event_data: &Map<String, Value>,
    payload: &Map<String, Value>,
    result: &Value,
) -> bool {
    let marker = Some("waiting_for_user_input");
    for candidate in [Some(event_data), Some(payload), result.as_object()] {
        let Some(candidate) = candidate else {
            continue;
        };
        if candidate.get("silent_exit_reason").and_then(Value::as_str) == marker {
            return true;
        }
        if candidate
            .get("response")
            .and_then(Value::as_object)
            .and_then(|response| response.get("silent_exit_reason"))
            .and_then(Value::as_str)
            == marker
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests;
