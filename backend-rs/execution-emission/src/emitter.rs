// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Streaming emit pipeline for the execution callback.
//!
//! Mirrors `StatusUpdatingEmitter` + `WebSocketResultEmitter` +
//! `WebPageSocketEmitter` in `app/services/execution/emitters/`. The wrapper
//! persists streamed content and mixed-content blocks into Redis and then
//! forwards the event to the Socket.IO emitter, which publishes to the
//! `socketio` channel.
use std::time::{Duration, Instant};

use brz_redis::{Redis, RedisResult};
use serde_json::{Map, Value, json};

use super::block_frames;
use super::socketio::{
    publish_chat_start, publish_emit, publish_emit_in_room, publish_task_created,
};
use wegent_execution_events::event::ExecutionEvent;
use wegent_execution_runtime::session;
use wegent_python_compat::py_json::utc_isoformat;

const TASK_STREAMING_ACTIVITY_TOUCH_INTERVAL: Duration = Duration::from_secs(1);

/// `STREAMING_STORAGE_FLUSH_INTERVAL_SECONDS`: the source debounces buffered
/// stream content and flushes it one second after the first buffered piece.
const STREAMING_STORAGE_FLUSH_INTERVAL: Duration = Duration::from_secs(1);

const STREAM_BOUNDARY_EVENT_TYPES: [&str; 6] = [
    "tool_start",
    "tool_argument_delta",
    "tool_argument_done",
    "tool_result",
    "block_created",
    "block_updated",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum StreamContentType {
    Text,
    Thinking,
}

struct BufferedStreamContent {
    content_type: StreamContentType,
    content: String,
    block_id: Option<String>,
    block_offset: Option<u64>,
}

/// `WebSocketResultEmitter`'s constructor data for the START branch's
/// `task:created` frame (`websocket.py:210-260` -> `webpage_ws_chat_emitter.py`
/// `emit_task_created`). Every field is required: the source emits only when
/// all of them are set.
#[derive(Debug, Clone)]
pub struct CreatedTask {
    pub user_id: i64,
    pub team_id: i64,
    pub team_name: String,
    pub title: String,
    pub is_group_chat: bool,
    pub project_id: i64,
}

async fn refresh_activity(redis: &impl Redis, task: i64, subtask: i64, started: &str) {
    if let Err(error) = session::touch_task_streaming_activity(redis, task, subtask, started).await
    {
        tracing::warn!(%error, "callback streaming activity touch failed");
    }
}

/// The wrapper that persists stream state before forwarding to Socket.IO.
///
/// The emitter owns its Redis handle so a response-body stream can retain it
/// across polls; `RedisService` clones share one pool.
pub struct StatusUpdatingEmitter<R: Redis, L: crate::LocalEmit> {
    redis: R,
    local: L,
    task_id: i64,
    subtask_id: i64,
    observed_started_at: String,
    buffer: Vec<BufferedStreamContent>,
    first_buffered_at: Option<Instant>,
    flush_wait: Option<std::pin::Pin<Box<dyn Future<Output = ()> + Send + Sync>>>,
    last_activity_touch: Option<Instant>,
    created_task: Option<CreatedTask>,
}

impl<R: Redis, L: crate::LocalEmit + Default> StatusUpdatingEmitter<R, L> {
    pub fn new(redis: R, task_id: i64, subtask_id: i64) -> Self {
        Self::with_local_emit(redis, task_id, subtask_id, L::default())
    }
}

impl<R: Redis, L: crate::LocalEmit> StatusUpdatingEmitter<R, L> {
    pub fn with_local_emit(redis: R, task_id: i64, subtask_id: i64, local: L) -> Self {
        Self {
            redis,
            local,
            task_id,
            subtask_id,
            observed_started_at: utc_isoformat(chrono::Utc::now()),
            buffer: Vec::new(),
            first_buffered_at: None,
            flush_wait: None,
            last_activity_touch: None,
            created_task: None,
        }
    }

    #[cfg(feature = "test-support")]
    #[doc(hidden)]
    pub fn observed_started_at_for_test(&mut self) -> &mut String {
        &mut self.observed_started_at
    }

    /// Attach the START branch's `task:created` identity.
    pub fn with_created_task(mut self, created: CreatedTask) -> Self {
        self.created_task = Some(created);
        self
    }

    /// Batch matching content types and provider IDs without crossing an explicit
    /// Unicode code-point offset gap or merging overlapping callback replays.
    fn buffer_content(
        &mut self,
        content_type: StreamContentType,
        content: &str,
        block_id: Option<&str>,
        block_offset: Option<u64>,
    ) {
        if content.is_empty() {
            return;
        }
        if self.first_buffered_at.is_none() {
            self.first_buffered_at = Some(Instant::now());
        }
        match self.buffer.last_mut() {
            Some(last)
                if last.content_type == content_type
                    && last.block_id.as_deref() == block_id
                    && block_offset.is_none_or(|offset| {
                        last.block_offset.and_then(|previous| {
                            previous.checked_add(last.content.chars().count() as u64)
                        }) == Some(offset)
                    }) =>
            {
                last.content.push_str(content);
            }
            _ => self.buffer.push(BufferedStreamContent {
                content_type,
                content: content.to_string(),
                block_id: block_id.map(str::to_string),
                block_offset,
            }),
        }
    }

    /// The instant when `_flush_stream_storage_after_delay` fires.
    ///
    /// The source arms one detached `asyncio.sleep(1.0)` task per buffered
    /// run, so the batch boundary is exactly one second after the first piece
    /// of that run. Callers must wake at this instant; checking only on an
    /// unrelated periodic tick stretches the batch and stores different
    /// `chat:streaming:*` content than the source.
    pub fn flush_deadline(&self) -> Option<Instant> {
        self.first_buffered_at
            .map(|first| first + STREAMING_STORAGE_FLUSH_INTERVAL)
    }

    /// Keep the same timer when another SSE read wins the select.
    pub async fn wait_for_flush(&mut self) {
        let Some(at) = self.flush_deadline() else {
            return std::future::pending().await;
        };
        let _id = self.subtask_id;
        self.flush_wait
            .get_or_insert_with(|| {
                Box::pin(tokio::time::sleep(
                    at.saturating_duration_since(Instant::now()),
                ))
            })
            .await;
    }

    /// `_flush_stream_storage_after_delay`: write the buffered content once the
    /// source's one-second debounce has elapsed.
    ///
    /// The source arms one detached `asyncio.sleep(1.0)` task per buffered run,
    /// and that task only writes the `chat:streaming:*` batch. Cancellation
    /// reads belong to the readers instead: `raw_chat_stream` reads
    /// `is_cancelled` once per consumed event, and `dispatch_sse`'s
    /// `_wait_for_sse_cancellation` poller reads it once per second. A flush
    /// tick must therefore not issue its own `GET chat:cancel:*`.
    pub async fn flush_due(&mut self) {
        self.flush_stream_storage().await;
    }

    /// Persist buffered items in arrival order, retaining each identified text
    /// block's starting offset so Redis can discard only its replayed prefix.
    async fn flush_stream_storage(&mut self) {
        if self.write_buffer().await {
            self.touch_activity(Instant::now()).await;
        }
    }

    /// Detach the batch like Python's timer task. The reader may accept
    /// another SSE chunk while these Redis writes are still outstanding.
    pub fn take_delayed_batch(&mut self) -> impl Future<Output = ()> + Send + use<R, L>
    where
        R: Clone,
    {
        let pending = self.take_buffer();
        let redis = self.redis.clone();
        let subtask = self.subtask_id;
        async move { Self::write_items(&redis, subtask, pending).await }
    }

    /// A boundary with no new deltas can refresh activity concurrently
    /// with the timer task. Never start a second batch ahead of the first.
    pub fn has_buffered_content(&self) -> bool {
        !self.buffer.is_empty()
    }

    pub fn delayed_activity(&mut self) -> impl Future<Output = ()> + Send + use<R, L>
    where
        R: Clone,
    {
        let redis = self.redis.clone();
        let (task, subtask) = (self.task_id, self.subtask_id);
        let started = self.observed_started_at.clone();
        self.last_activity_touch = Some(Instant::now());
        async move { refresh_activity(&redis, task, subtask, &started).await }
    }

    /// A boundary can arrive after the timer took all pending deltas but
    /// before their Redis writes finish. Keep the two activity updates
    /// independent, then drain both before moving to another batch.
    pub async fn finish_boundary_during_batch(
        &mut self,
        write: impl Future<Output = ()>,
        event: &mut ExecutionEvent,
        forward: bool,
    ) -> RedisResult<()>
    where
        R: Clone,
    {
        let redis = self.redis.clone();
        let (task, subtask) = (self.task_id, self.subtask_id);
        let started = self.observed_started_at.clone();
        let flush = async {
            write.await;
            let refreshed_at = Instant::now();
            refresh_activity(&redis, task, subtask, &started).await;
            refreshed_at
        };
        let boundary = async {
            if forward {
                self.emit(event).await
            } else {
                self.emit_persist_only(event).await
            }
        };
        let (refreshed_at, result) = tokio::join!(flush, boundary);
        self.last_activity_touch = Some(
            self.last_activity_touch
                .map_or(refreshed_at, |last| last.max(refreshed_at)),
        );
        result
    }

    /// Drain an earlier activity write before issuing another one. A boundary
    /// may already have new buffered deltas while that earlier write is pending.
    pub async fn finish_delayed_flush(&mut self, activity: impl Future<Output = ()>) {
        let ((), wrote) = tokio::join!(activity, self.write_buffer());
        if wrote {
            self.touch_activity(Instant::now()).await;
        }
    }

    pub fn is_stream_boundary(kind: &str) -> bool {
        STREAM_BOUNDARY_EVENT_TYPES.contains(&kind)
    }

    fn take_buffer(&mut self) -> Vec<BufferedStreamContent> {
        self.first_buffered_at = None;
        self.flush_wait = None;
        std::mem::take(&mut self.buffer)
    }

    async fn write_buffer(&mut self) -> bool {
        let pending = self.take_buffer();
        if pending.is_empty() {
            return false;
        }
        Self::write_items(&self.redis, self.subtask_id, pending).await;
        true
    }

    async fn write_items(redis: &R, subtask: i64, pending: Vec<BufferedStreamContent>) {
        for item in pending {
            let result = match item.content_type {
                StreamContentType::Text => match item.block_id.as_deref() {
                    Some(block_id) => {
                        session::add_identified_text_content(
                            redis,
                            subtask,
                            &item.content,
                            block_id,
                            item.block_offset,
                        )
                        .await
                    }
                    None => session::add_text_content(redis, subtask, &item.content).await,
                },
                StreamContentType::Thinking => {
                    session::add_thinking_content(redis, subtask, &item.content).await
                }
            };
            if let Err(error) = result {
                tracing::warn!(%error, "callback stream content flush failed");
            }
        }
    }

    async fn touch_if_due(&mut self) -> RedisResult<()> {
        let now = Instant::now();
        if let Some(last) = self.last_activity_touch {
            let elapsed = now.saturating_duration_since(last).as_micros() as i64;
            if elapsed < TASK_STREAMING_ACTIVITY_TOUCH_INTERVAL.as_micros() as i64 {
                return Ok(());
            }
        }
        self.touch_activity(now).await;
        Ok(())
    }

    async fn touch_activity(&mut self, now: Instant) {
        refresh_activity(
            &self.redis,
            self.task_id,
            self.subtask_id,
            &self.observed_started_at,
        )
        .await;
        self.last_activity_touch = Some(now);
    }

    /// Emit one event: persist stream state, then forward to Socket.IO.
    pub async fn emit(&mut self, event: &mut ExecutionEvent) -> RedisResult<()> {
        self.persist(event).await?;

        // A terminal event's frames are emitted by the caller after the task
        // completion subsystem has run, so its `chat:done` payload carries the
        // collected result; see `mod.rs`.
        if !is_terminal(&event.event_type) {
            self.forward_to_socketio(event).await?;
        }
        Ok(())
    }

    /// Persist one event's stream state without forwarding it to Socket.IO.
    ///
    /// The chat-shell SSE dispatch wraps its emitter in
    /// `StatusUpdatingEmitter` exactly like the callback does, but its wrapped
    /// `SSEResultEmitter` writes to the caller's stream instead of publishing
    /// Socket.IO frames. The persistence half is identical.
    pub async fn emit_persist_only(&mut self, event: &mut ExecutionEvent) -> RedisResult<()> {
        self.persist(event).await
    }

    /// The chat-shell dispatch's pre-HTTP START: the Source's
    /// `_dispatch_chat_shell_sse` awaits `emitter.emit_start` on the wrapped
    /// emitter before opening the request, and that wrapper only publishes the
    /// frames — it never runs `StatusUpdatingEmitter.emit`, so no
    /// `chat:task_streaming` marker exists before the POST. The marker is
    /// established later, by the parsed `response.created` START that reaches
    /// [`Self::emit`].
    pub async fn emit_start_forward_only(
        &mut self,
        message_id: Option<i64>,
        data: &Value,
    ) -> RedisResult<()> {
        let mut event = ExecutionEvent::new(
            wegent_execution_events::event::EventType::Start,
            self.task_id,
            self.subtask_id,
        );
        event.message_id = message_id;
        event.data = data.as_object().cloned().unwrap_or_default();
        self.forward_to_socketio(&event).await
    }

    /// Buffer body deltas with their optional provider identity, then flush them
    /// before collecting a boundary event's completed block snapshot.
    async fn persist(&mut self, event: &mut ExecutionEvent) -> RedisResult<()> {
        match event.event_type.as_str() {
            "start" => {
                self.observed_started_at = utc_isoformat(chrono::Utc::now());
                session::set_task_streaming_status(
                    &self.redis,
                    self.task_id,
                    self.subtask_id,
                    0,
                    "",
                )
                .await?;
            }
            "chunk" => self.buffer_content(
                StreamContentType::Text,
                &event.content,
                event
                    .data
                    .get("block_id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty()),
                event.data.get("block_offset").and_then(Value::as_u64),
            ),
            "thinking" => {
                self.buffer_content(StreamContentType::Thinking, &event.content, None, None);
            }
            kind if STREAM_BOUNDARY_EVENT_TYPES.contains(&kind) => {
                self.flush_stream_storage().await;
                self.touch_if_due().await?;
            }
            _ => {}
        }

        self.collect_blocks(event).await
    }

    /// Finish the request: flush buffered stream content like `close()`.
    pub async fn close(&mut self) {
        self.flush_stream_storage().await;
    }

    async fn collect_blocks(&mut self, event: &mut ExecutionEvent) -> RedisResult<()> {
        match event.event_type.as_str() {
            "tool_start" => {
                let display_name = event.data.get("display_name").and_then(Value::as_str);
                let tool_protocol = event.data.get("tool_protocol").and_then(Value::as_str);
                let server_label = event.data.get("server_label").and_then(Value::as_str);
                session::add_tool_block(
                    &self.redis,
                    self.subtask_id,
                    event.tool_use_id.as_deref().unwrap_or_default(),
                    event.tool_name.as_deref().unwrap_or_default(),
                    event.tool_input.as_ref(),
                    display_name,
                    tool_protocol,
                    server_label,
                )
                .await?;
                if event.data.get("argument_status").and_then(Value::as_str) == Some("streaming") {
                    session::update_tool_block_status(
                        &self.redis,
                        self.subtask_id,
                        event.tool_use_id.as_deref().unwrap_or_default(),
                        Some("generating_arguments"),
                        None,
                        event.tool_input.as_ref(),
                        None,
                        None,
                        None,
                    )
                    .await?;
                }
            }
            "tool_argument_delta" => {
                if let Some(tool_use_id) = event.tool_use_id.as_deref() {
                    session::update_tool_block_status(
                        &self.redis,
                        self.subtask_id,
                        tool_use_id,
                        Some("generating_arguments"),
                        None,
                        event.tool_input.as_ref(),
                        None,
                        None,
                        None,
                    )
                    .await?;
                }
            }
            "tool_argument_done" => {
                if let Some(tool_use_id) = event.tool_use_id.as_deref() {
                    session::update_tool_block_status(
                        &self.redis,
                        self.subtask_id,
                        tool_use_id,
                        Some("pending"),
                        None,
                        event.tool_input.as_ref(),
                        None,
                        None,
                        None,
                    )
                    .await?;
                }
            }
            "tool_result" => {
                if let Some(tool_use_id) = event.tool_use_id.as_deref() {
                    let failed = matches!(
                        event.data.get("status").and_then(Value::as_str),
                        Some("failed" | "error")
                    );
                    let tool_protocol = event.data.get("tool_protocol").and_then(Value::as_str);
                    let server_label = event.data.get("server_label").and_then(Value::as_str);
                    session::update_tool_block_status(
                        &self.redis,
                        self.subtask_id,
                        tool_use_id,
                        Some(if failed { "error" } else { "done" }),
                        event.tool_output.as_ref(),
                        event.tool_input.as_ref(),
                        event.data.get("render_payload"),
                        tool_protocol,
                        server_label,
                    )
                    .await?;
                }
            }
            "block_created" => {
                // `add_block` mutates the same block object the source later
                // forwards to Socket.IO, so its generated id/timestamp appear
                // in the emitted payload.
                if let Some(Value::Object(block)) = event.data.get_mut("block") {
                    session::add_block(&self.redis, self.subtask_id, block).await?;
                }
            }
            "block_updated" => {
                let block_id = event.data.get("block_id").and_then(Value::as_str);
                let updates = event.data.get("updates").and_then(Value::as_object);
                if let (Some(block_id), Some(updates)) = (block_id, updates) {
                    let existing =
                        session::get_block(&self.redis, self.subtask_id, block_id).await?;
                    let mut block = match existing {
                        Some(mut block) => {
                            for (key, value) in updates {
                                block.insert(key.clone(), value.clone());
                            }
                            block
                        }
                        None => {
                            let mut block = Map::new();
                            block.insert("id".into(), Value::String(block_id.to_string()));
                            block.insert("type".into(), Value::String("tool".into()));
                            block.insert("tool_use_id".into(), Value::String(block_id.to_string()));
                            for (key, value) in updates {
                                block.insert(key.clone(), value.clone());
                            }
                            block
                        }
                    };
                    session::add_block(&self.redis, self.subtask_id, &mut block).await?;
                }
            }
            _ => {}
        }
        // Arm on the first delta, just as Python creates its delayed flush
        // task. A tool boundary in the same SSE chunk may cancel this batch
        // before the reader returns to its outer select.
        if self.first_buffered_at.is_some() && self.flush_wait.is_none() {
            tokio::select! {
                biased;
                _ = self.wait_for_flush() => self.flush_due().await,
                _ = std::future::ready(()) => {}
            }
        }
        Ok(())
    }

    /// `WebSocketResultEmitter.emit` + `WebPageSocketEmitter` payloads.
    async fn forward_to_socketio(&self, event: &ExecutionEvent) -> RedisResult<()> {
        match event.event_type.as_str() {
            "start" => {
                let shell_type = event
                    .data
                    .get("shell_type")
                    .and_then(Value::as_str)
                    .unwrap_or("Chat");
                let bot_name = event.data.get("bot_name").cloned().unwrap_or(Value::Null);
                publish_chat_start(
                    &self.local,
                    &self.redis,
                    event.task_id,
                    event.subtask_id,
                    bot_name,
                    shell_type,
                    event.message_id,
                )
                .await?;
                // `WebSocketResultEmitter.emit`'s START branch also emits
                // `task:created` for the owner's user room.
                if let Some(created) = &self.created_task {
                    publish_task_created(&self.local, &self.redis, event.task_id, created).await?;
                }
            }
            "chunk" => {
                let payload = chunk_payload(
                    event,
                    event.content.clone(),
                    event.offset,
                    event.message_id,
                    event.data.get("block_id").and_then(Value::as_str),
                    event.data.get("block_offset").cloned(),
                    event.result.clone(),
                );
                publish_emit(
                    &self.local,
                    &self.redis,
                    "chat:chunk",
                    event.task_id,
                    payload,
                )
                .await?;
            }
            "thinking" => {
                let mut result = Map::new();
                result.insert(
                    "reasoning_chunk".into(),
                    Value::String(event.content.clone()),
                );
                let payload = chunk_payload(
                    event,
                    String::new(),
                    event.offset,
                    event.message_id,
                    None,
                    None,
                    Some(Value::Object(result)),
                );
                publish_emit(
                    &self.local,
                    &self.redis,
                    "chat:chunk",
                    event.task_id,
                    payload,
                )
                .await?;
            }
            "tool_start" => {
                block_frames::publish_tool_block_created(&self.local, &self.redis, event).await?;
            }
            "tool_argument_delta" | "tool_argument_done" => {
                let status = if event.event_type == "tool_argument_delta" {
                    "generating_arguments"
                } else {
                    "pending"
                };
                block_frames::publish_argument_updated(&self.local, &self.redis, event, status)
                    .await?;
            }
            "tool_result" => {
                block_frames::publish_result_updated(&self.local, &self.redis, event).await?;
            }
            "block_created" => {
                block_frames::publish_direct_block_created(&self.local, &self.redis, event).await?;
            }
            "block_updated" => {
                block_frames::publish_direct_block_updated(&self.local, &self.redis, event).await?;
            }
            "status_updated" => {
                super::status_frames::emit_status_updated(&self.local, &self.redis, event).await?;
            }
            _ => {}
        }
        Ok(())
    }
}

fn is_terminal(event_type: &str) -> bool {
    matches!(event_type, "done" | "error" | "cancelled")
}

/// `WebSocketResultEmitter.emit`'s terminal branch
/// (`app/services/execution/emitters/websocket.py:157-191`): the event's own
/// frame, then the `task:status` frame for the owner's `user:{user_id}` room.
///
/// The caller runs this after the completion subsystem has collected the final
/// result, so `result` is the payload the wrapped emitter forwards for DONE.
pub async fn emit_terminal_frames<R: Redis>(
    local: &impl crate::LocalEmit,
    redis: &R,
    event: &ExecutionEvent,
    user_id: Option<i64>,
    result: &Value,
    contexts: Option<&Value>,
) -> RedisResult<()> {
    let (name, status, payload) = match event.event_type.as_str() {
        "error" => ("chat:error", "FAILED", websocket_error_payload(event)),
        "cancelled" => ("chat:cancelled", "CANCELLED", cancelled_payload(event)),
        _ => return emit_done_frames(local, redis, event, user_id, result, None, contexts).await,
    };
    publish_emit(local, redis, name, event.task_id, payload).await?;
    emit_task_status_frame(local, redis, event, user_id, status).await
}

pub use block_frames::guidance_created_payloads;

#[allow(clippy::too_many_arguments)]
pub async fn emit_terminal_frames_once<R: Redis>(
    redis: &R,
    event: &ExecutionEvent,
    user_id: Option<i64>,
    result: &Value,
    (task_status, progress): (&str, Option<i64>),
    contexts: Option<&Value>,
    attempt: Option<&str>,
    guidance: Option<Vec<Value>>,
) -> RedisResult<()> {
    let room = format!("task:{}", event.task_id);
    let publish = async |name: &str, room: &str, step: &str, payload: Value| {
        let key = wegent_execution_runtime::delivery::attempt_notification_key(
            event.task_id,
            event.subtask_id,
            step,
            attempt,
        );
        super::socketio::publish_terminal_emit(redis, &key, name, room, payload).await
    };
    let (name, payload) = match event.event_type.as_str() {
        "error" => ("chat:error", error_payload(event)),
        "cancelled" => ("chat:cancelled", cancelled_payload(event)),
        _ => {
            let guidance = match guidance {
                Some(blocks) => blocks
                    .into_iter()
                    .map(|block| {
                        json!({
                            "task_id": event.task_id,
                            "subtask_id": event.subtask_id,
                            "block": block,
                        })
                    })
                    .collect(),
                None => guidance_created_payloads(event.task_id, event.subtask_id, result),
            };
            for (index, payload) in guidance.into_iter().enumerate() {
                publish(
                    "chat:block_created",
                    &room,
                    &format!("guidance:{index}"),
                    payload,
                )
                .await?;
            }
            ("chat:done", done_payload(event, result, contexts))
        }
    };
    publish(name, &room, "result", payload).await?;
    if let Some(user_id) = user_id {
        let mut payload = task_status_payload(event, task_status).await?;
        if matches!(task_status, "PENDING" | "RUNNING" | "PENDING_CONFIRMATION") {
            payload["progress"] = json!(progress);
        }
        publish("task:status", &format!("user:{user_id}"), "status", payload).await?;
    }
    Ok(())
}

/// `WebSocketResultEmitter.emit`'s DONE branch: the `chat:done` result frame
/// for `task:{task_id}`, then the `task:status` frame.
///
/// `contexts` is the completed assistant message's committed context briefs
/// (`websocket.py:_load_context_briefs` -> `get_briefs_by_subtask`), which the
/// Source always includes in the `chat:done` payload. Error/cancelled frames
/// carry no `contexts` field.
pub async fn emit_done_frames<R: Redis>(
    local: &impl crate::LocalEmit,
    redis: &R,
    event: &ExecutionEvent,
    user_id: Option<i64>,
    result: &Value,
    task_status: Option<&str>,
    contexts: Option<&Value>,
) -> RedisResult<()> {
    // `_emit_result_guidance_blocks` runs before `emit_chat_done`.
    block_frames::publish_guidance_blocks(local, redis, event, result).await?;
    publish_emit(
        local,
        redis,
        "chat:done",
        event.task_id,
        done_payload(event, result, contexts),
    )
    .await?;

    let status = task_status.unwrap_or(match event.event_type.as_str() {
        "error" => "FAILED",
        "cancelled" => "CANCELLED",
        _ => "COMPLETED",
    });
    emit_task_status_frame(local, redis, event, user_id, status).await
}

fn done_payload(event: &ExecutionEvent, result: &Value, contexts: Option<&Value>) -> Value {
    let sanitized = match sanitize_client_payload(result) {
        Value::Object(object) if object.is_empty() => Value::Object(object),
        other => other,
    };
    let mut payload = Map::new();
    payload.insert("task_id".into(), json!(event.task_id));
    payload.insert("subtask_id".into(), json!(event.subtask_id));
    payload.insert("offset".into(), json!(event.offset));
    payload.insert("result".into(), sanitized);
    payload.insert(
        "message_id".into(),
        event.message_id.map_or(Value::Null, |value| json!(value)),
    );
    // `emit_chat_done` always includes the `contexts` key for DONE frames.
    payload.insert("contexts".into(), contexts.cloned().unwrap_or(Value::Null));
    Value::Object(payload)
}

/// `_emit_task_status`'s `task:status` frame; it returns early without a task
/// owner.
async fn emit_task_status_frame<R: Redis>(
    local: &impl crate::LocalEmit,
    redis: &R,
    event: &ExecutionEvent,
    user_id: Option<i64>,
    status: &str,
) -> RedisResult<()> {
    let Some(user_id) = user_id else {
        return Ok(());
    };
    publish_emit_in_room(
        local,
        redis,
        "task:status",
        &format!("user:{user_id}"),
        task_status_payload(event, status).await?,
    )
    .await
    .map(|_| ())
}

/// `emit_chat_error`'s payload (`webpage_websocket_chat_emitter.py:207-215`):
/// a fixed key order with the optional `type`/`message_id` omitted when unset.
// The direct WebSocket emitter carries the supplied error type. The
// resumable adapter below also publishes structured error classification.
fn websocket_error_payload(event: &ExecutionEvent) -> Value {
    if !matches!(
        event.error_code.as_deref(),
        Some("executor_not_started" | "executor_missing" | "executor_heartbeat_timeout")
    ) {
        return error_payload(event);
    }
    let mut payload =
        json!({"subtask_id":event.subtask_id,"error":event.error,"task_id":event.task_id});
    if let Some(code) = &event.error_code {
        payload["type"] = json!(code);
    }
    if let Some(id) = event.message_id {
        payload["message_id"] = json!(id);
    }
    payload
}

fn error_payload(event: &ExecutionEvent) -> Value {
    let error = event
        .error
        .as_deref()
        .filter(|text| !text.is_empty())
        .unwrap_or("Unknown error");
    let mut payload = Map::new();
    payload.insert("subtask_id".into(), json!(event.subtask_id));
    payload.insert("error".into(), Value::String(error.to_string()));
    payload.insert("task_id".into(), json!(event.task_id));
    let info =
        wegent_protocol::chat_errors::classify_chat_error(event.error_code.as_deref(), Some(error));
    payload.insert(
        "type".into(),
        json!(event.error_code.as_deref().unwrap_or(info.code)),
    );
    payload.insert(
        "error_info".into(),
        json!({
            "code": info.code,
            "category": info.category,
            "retry_policy": info.retry_policy,
            "stage": wegent_protocol::chat_errors::error_stage(info.code),
        }),
    );
    if let Some(message_id) = event.message_id {
        payload.insert("message_id".into(), json!(message_id));
    }
    Value::Object(payload)
}

/// `emit_chat_cancelled`'s payload (`webpage_websocket_chat_emitter.py:240-244`).
fn cancelled_payload(event: &ExecutionEvent) -> Value {
    let mut payload = Map::new();
    payload.insert("task_id".into(), json!(event.task_id));
    payload.insert("subtask_id".into(), json!(event.subtask_id));
    Value::Object(payload)
}

/// `emit_task_status`'s payload (`webpage_websocket_chat_emitter.py:575-585`).
async fn task_status_payload(event: &ExecutionEvent, status: &str) -> RedisResult<Value> {
    let mut payload = Map::new();
    payload.insert("task_id".into(), json!(event.task_id));
    payload.insert("status".into(), Value::String(status.to_string()));
    payload.insert("progress".into(), Value::Null);
    if matches!(status, "COMPLETED" | "FAILED" | "CANCELLED") {
        let clock = chrono::Local::now();
        let stamp = clock.format("%Y-%m-%dT%H:%M:%S%.6f").to_string();
        payload.insert("completed_at".into(), Value::String(stamp));
    }
    Ok(Value::Object(payload))
}

/// `app/utils/client_payload_sanitizer.py sanitize_client_payload`: drop the
/// private workflow URL keys anywhere in the payload, preserving every other
/// key and its order.
fn sanitize_client_payload(payload: &Value) -> Value {
    const PRIVATE_KEYS: [&str; 3] = ["polling_url", "query_url", "task_url"];
    match payload {
        Value::Object(object) => Value::Object(
            object
                .iter()
                .filter(|(key, _)| !PRIVATE_KEYS.contains(&key.as_str()))
                .map(|(key, value)| (key.clone(), sanitize_client_payload(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(sanitize_client_payload).collect()),
        other => other.clone(),
    }
}

/// `emit_chat_chunk` payload: fixed keyword order with optional fields.
fn chunk_payload(
    event: &ExecutionEvent,
    content: String,
    offset: i64,
    message_id: Option<i64>,
    block_id: Option<&str>,
    block_offset: Option<Value>,
    result: Option<Value>,
) -> Value {
    let mut payload = Map::new();
    payload.insert("subtask_id".into(), json!(event.subtask_id));
    payload.insert("content".into(), Value::String(content));
    payload.insert("offset".into(), json!(offset));
    payload.insert("task_id".into(), json!(event.task_id));
    if let Some(message_id) = message_id {
        payload.insert("message_id".into(), json!(message_id));
    }
    if let Some(block_id) = block_id {
        payload.insert("block_id".into(), Value::String(block_id.to_string()));
    }
    if let Some(block_offset) = block_offset.filter(|value| !value.is_null()) {
        payload.insert("block_offset".into(), block_offset);
    }
    if let Some(result) = result {
        payload.insert("result".into(), result);
    }
    Value::Object(payload)
}

#[cfg(any(test, feature = "test-support"))]
#[doc(hidden)]
pub fn chunk_payload_for_test(
    event: &ExecutionEvent,
    content: &str,
    offset: i64,
    message_id: Option<i64>,
    block_id: Option<&str>,
    block_offset: Option<Value>,
    result: Option<Value>,
) -> Value {
    chunk_payload(
        event,
        content.to_string(),
        offset,
        message_id,
        block_id,
        block_offset,
        result,
    )
}

#[cfg(test)]
#[path = "emitter_tests.rs"]
mod done_frame_tests;
