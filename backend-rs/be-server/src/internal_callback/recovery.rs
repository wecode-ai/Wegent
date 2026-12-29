// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Redis indexes unfinished work. The writer's task labels decide what to replay.
mod layout;
mod legacy_pipeline;
#[cfg(test)]
mod tests;

use layout::NativeQueue;
pub(crate) use layout::RecoveryMode;

use std::sync::{Arc, Weak};
use std::time::Duration;

use brz_mysql::{Json, MysqlTransaction};
use brz_redis::{Redis, RedisService};
use serde_json::Value;
use tokio::task::JoinSet;
use wegent_execution_completion::pipeline_recovery::Reservation;

use crate::responses::dispatch::DispatchResources;

use super::{completion, deliver_terminal_callback, event::ExecutionEvent, tables};

pub(super) const QUEUE: &str = "wegent:terminal-delivery:pending:rust";
pub(super) const EVENTS: &str = "{wegent:terminal-delivery:pending:rust}:events";
pub(crate) const EMBEDDED_CHAT: &str = "_embedded_chat";
pub(crate) const CLOSE_ONLY: &str = "close_only";
const DEVICE_DISPATCH_PREFIX: &str = "device-dispatch:";
const RETRY_SECONDS: i64 = 5;
const MAX_RECOVERIES: usize = 8;

pub(crate) async fn track(
    mode: RecoveryMode,
    redis: &RedisService,
    task_id: i64,
    subtask_id: i64,
    event: Option<&Value>,
) -> brz_redis::RedisResult<()> {
    track_member(
        mode.native_queue(),
        redis,
        &format!("{task_id}:{subtask_id}"),
        event,
    )
    .await
}

async fn track_member(
    queue: NativeQueue,
    redis: &RedisService,
    member: &str,
    event: Option<&Value>,
) -> brz_redis::RedisResult<()> {
    let member = queue.encode(member);
    if let Some(event) = event {
        let score = next_attempt().to_string();
        let payload = event.to_string();
        redis
            .eval::<_, _, _, i64>(
                "redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
             return redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[3])",
                [queue.key, queue.events],
                [member.as_ref(), score.as_str(), payload.as_str()],
            )
            .await?;
    } else {
        redis
            .zadd(queue.key, next_attempt() as f64, member.as_ref())
            .await?;
    }
    Ok(())
}

pub(super) async fn retire(
    mode: RecoveryMode,
    redis: &RedisService,
    task_id: i64,
    subtask_id: i64,
) -> brz_redis::RedisResult<()> {
    retire_member(
        mode.native_queue(),
        redis,
        &format!("{task_id}:{subtask_id}"),
    )
    .await
}

async fn retire_member(
    queue: NativeQueue,
    redis: &RedisService,
    member: &str,
) -> brz_redis::RedisResult<()> {
    let member = queue.encode(member);
    redis
        .eval::<_, _, _, i64>(
            "redis.call('HDEL', KEYS[2], ARGV[1])
         return redis.call('ZREM', KEYS[1], ARGV[1])",
            [queue.key, queue.events],
            [member.as_ref()],
        )
        .await?;
    Ok(())
}

pub(super) fn device_dispatch_member(task_id: i64, subtask_id: i64) -> String {
    format!("{DEVICE_DISPATCH_PREFIX}{task_id}:{subtask_id}")
}

pub(super) async fn settle_device_dispatch(
    state: &Arc<DispatchResources>,
    event: &ExecutionEvent,
    retry_index_write: bool,
) -> anyhow::Result<()> {
    let redis = state
        .requests
        .redis
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("device dispatch recovery requires Redis"))?;
    // Keep a separate record so ordinary callback delivery cannot retire a
    // pending replay for a Responses subscriber.
    let member = device_dispatch_member(event.task_id, event.subtask_id);
    let payload = event.to_value();
    loop {
        match track_member(
            state.recovery_mode.native_queue(),
            redis,
            &member,
            Some(&payload),
        )
        .await
        {
            Ok(()) => break,
            Err(error) if retry_index_write => {
                tracing::warn!(%error, member, "device dispatch recovery index write will retry");
                tokio::time::sleep(Duration::from_secs(RETRY_SECONDS as u64)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
    // From here the recovery worker can retry reads and delivery on its own.
    recover(state, &member, None).await
}

fn next_attempt() -> i64 {
    chrono::Utc::now().timestamp() + RETRY_SECONDS
}

pub(crate) fn start(app: &Arc<DispatchResources>) {
    if app.requests.redis.is_none() {
        return;
    }
    if app.recovery_mode != RecoveryMode::RustUnified {
        tokio::spawn(run(Arc::downgrade(app)));
    }
    if app.recovery_mode != RecoveryMode::Default {
        legacy_pipeline::start(app);
    }
}

async fn run(app: Weak<DispatchResources>) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let mut jobs = JoinSet::new();
    loop {
        tokio::select! {
            Some(result) = jobs.join_next(), if !jobs.is_empty() => {
                if let Err(error) = result {
                    tracing::warn!(%error, "terminal recovery worker exited");
                }
            }
            _ = tick.tick(), if jobs.len() < MAX_RECOVERIES => {
                let Some(state) = app.upgrade() else { return };
                let redis = state.requests.redis.as_ref().expect("recovery requires Redis");
                match due(state.recovery_mode.native_queue(), redis, MAX_RECOVERIES - jobs.len()).await {
                    Ok(members) => for member in members {
                        let state = state.clone();
                        jobs.spawn(async move {
                            if let Err(error) = Box::pin(recover(&state, &member, None)).await {
                                tracing::warn!(%error, member, "terminal recovery will retry");
                            }
                        });
                    },
                    Err(error) => tracing::warn!(%error, "terminal recovery index unavailable"),
                }
            }
        }
    }
}

async fn due(
    queue: NativeQueue,
    redis: &RedisService,
    limit: usize,
) -> brz_redis::RedisResult<Vec<String>> {
    redis
        .eval(
            "local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[3])
         for _, member in ipairs(due) do redis.call('ZADD', KEYS[1], ARGV[2], member) end
         return due",
            [queue.key],
            [
                chrono::Utc::now().timestamp().to_string(),
                next_attempt().to_string(),
                limit.to_string(),
            ],
        )
        .await
}

async fn recover(
    state: &Arc<DispatchResources>,
    member: &str,
    reservation: Option<&Reservation>,
) -> anyhow::Result<()> {
    let device_dispatch = member.strip_prefix(DEVICE_DISPATCH_PREFIX);
    let Some((task_id, subtask_id)) = device_dispatch.unwrap_or(member).split_once(':') else {
        return Ok(());
    };
    let task_id: i64 = task_id.parse()?;
    let subtask_id: i64 = subtask_id.parse()?;
    let redis = state
        .requests
        .redis
        .as_ref()
        .expect("recovery requires Redis");
    let delivery = completion::Delivery::Callback;
    if redis
        .get::<_, String>(completion::delivery_lock_key(subtask_id, delivery))
        .await?
        .is_some()
    {
        return Ok(());
    }
    completion::with_delivery_lock(
        redis,
        subtask_id,
        delivery,
        || anyhow::anyhow!("terminal delivery lease unavailable"),
        || async {
            if let Some(reservation) = reservation
                && !reservation.is_current(redis).await?
            {
                return Ok(());
            }
            if device_dispatch.is_some() {
                recover_device_dispatch_locked(state, redis, member).await
            } else {
                recover_locked(state, redis, task_id, subtask_id).await
            }
        },
    )
    .await
}

async fn recover_device_dispatch_locked(
    state: &Arc<DispatchResources>,
    redis: &RedisService,
    member: &str,
) -> anyhow::Result<()> {
    let queue = state.recovery_mode.native_queue();
    if let Some(raw) = redis
        .hget::<_, _, String>(queue.events, queue.encode(member).as_ref())
        .await?
    {
        let event = ExecutionEvent::from_value(&serde_json::from_str(&raw)?);
        super::device_dispatch::settle_locked(state, redis, &event).await?;
    }
    retire_member(queue, redis, member).await?;
    Ok(())
}

#[cfg(test)]
pub(super) async fn retry_device_dispatch(
    state: &Arc<DispatchResources>,
    task_id: i64,
    subtask_id: i64,
) -> anyhow::Result<()> {
    recover(state, &device_dispatch_member(task_id, subtask_id), None).await
}

async fn recover_locked(
    state: &Arc<DispatchResources>,
    redis: &RedisService,
    task_id: i64,
    subtask_id: i64,
) -> anyhow::Result<()> {
    let (task_table, subtask_table) = completion::resolve_tables(
        Some(state.requests.task_store.as_ref()),
        tables(&state.requests.task_store),
        task_id,
    )
    .await?;
    let mysql = state
        .requests
        .mysql
        .route(crate::task_routing::ByTaskId(task_id as u64));
    let task: Option<(Json<Value>,)> = mysql
        .with_transaction(async |tx| {
            tx.fetch_optional(
                format!("SELECT json FROM {task_table} WHERE id = ? AND is_active IN (1, 2)"),
                (task_id,),
            )
            .await
        })
        .await?;
    let Some((Json(task),)) = task else {
        let queue = state.recovery_mode.native_queue();
        let member = format!("{task_id}:{subtask_id}");
        if let Some(raw) = redis
            .hget::<_, _, String>(queue.events, queue.encode(&member).as_ref())
            .await?
            && let Ok(saved) = serde_json::from_str::<Value>(&raw)
            && (saved[EMBEDDED_CHAT].as_bool() == Some(true)
                || saved[EMBEDDED_CHAT].as_str() == Some(CLOSE_ONLY))
        {
            let event = ExecutionEvent::from_value(&saved);
            if (event.task_id, event.subtask_id) == (task_id, subtask_id)
                && super::close_project_chat_stream(
                    &state.requests.mysql,
                    &state.requests.task_store,
                    &state.recovery_mode,
                    redis,
                    &event,
                )
                .await
                .map_err(|_| anyhow::anyhow!("stopped Chat delivery is still pending"))?
                .is_some()
            {
                return Ok(());
            }
        }
        retire(state.recovery_mode, redis, task_id, subtask_id).await?;
        return Ok(());
    };

    let child = super::pipeline::pending_child(&task, subtask_id);
    if let Some(child) = child
        && redis
            .get::<_, String>(super::pipeline::execution_lease_key(task_id, child))
            .await?
            .is_some()
    {
        return Ok(());
    }
    let label = completion::Delivery::Callback.label(subtask_id);
    let marker = task["metadata"]["labels"][label].as_str();
    let event = marker
        .and_then(|marker| serde_json::from_str::<Value>(marker).ok())
        .and_then(|saved| saved.get("event").map(ExecutionEvent::from_value));
    let event = match (event, child) {
        (Some(event), _) => event,
        (None, Some(_)) => ExecutionEvent::new(super::event::EventType::Done, task_id, subtask_id),
        _ => {
            let queue = state.recovery_mode.native_queue();
            let member = format!("{task_id}:{subtask_id}");
            let Some(raw) = redis
                .hget::<_, _, String>(queue.events, queue.encode(&member).as_ref())
                .await?
            else {
                retire(state.recovery_mode, redis, task_id, subtask_id).await?;
                return Ok(());
            };
            let saved: Value = serde_json::from_str(&raw)?;
            if saved[EMBEDDED_CHAT].as_str() == Some(CLOSE_ONLY)
                || completion::read_terminal_result(
                    &state.requests.mysql,
                    &subtask_table,
                    task_id,
                    subtask_id,
                )
                .await?
                .is_some()
            {
                retire(state.recovery_mode, redis, task_id, subtask_id).await?;
                return Ok(());
            }
            ExecutionEvent::from_value(&saved)
        }
    };
    replay_event(state, redis, event).await
}

async fn replay_event(
    state: &Arc<DispatchResources>,
    redis: &RedisService,
    mut event: ExecutionEvent,
) -> anyhow::Result<()> {
    let executor_name = event.executor_name.take();
    let executor_namespace = event.executor_namespace.take();
    let executor = (executor_name.as_deref(), executor_namespace.as_deref());
    let status = completion::terminal_status(&event.event_type)
        .ok_or_else(|| anyhow::anyhow!("invalid terminal recovery event"))?;
    deliver_terminal_callback(
        state,
        redis,
        &mut event,
        status,
        executor,
        super::CallbackMode::Immediate,
    )
    .await
    .map(|_| ())
    .map_err(|_| anyhow::anyhow!("terminal work is still pending"))
}
