// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Scan one bounded page of silent assistant attempts across all task shards.

use crate::config::env_or_dotenv;
use crate::executor_manager::ExecutorManager;
use crate::task_store::TaskStore;
use crate::task_view_state::CompletionHooks;
use anyhow::{Context, Result};
use brz_mysql::MysqlRow;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use brz_redis::{ErrorKind, Redis, SetExpiration, SetOptions};
use chrono::{DateTime, Local, NaiveDateTime, TimeDelta, Timelike, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::{collections::BinaryHeap, time::Duration};
use tokio::time::timeout;
use wegent_backend_persistence::redis_lock::{RELEASE_SCRIPT, RELEASE_SHA, lock_token};

const LOCK: &str = "wegent:lock:stalled_task_sweep_lock";
const CURSOR: &str = "stalled_task_sweep_cursor";
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);

// redis-py Lock.extend(replace_ttl=True).
const EXTEND_SHA: &str = "a4e8783852e6b949f9ef3a97212805108459a890";
const EXTEND_SCRIPT: &str = r#"
        local token = redis.call('get', KEYS[1])
        if not token or token ~= ARGV[1] then
            return 0
        end
        local expiration = redis.call('pttl', KEYS[1])
        if not expiration then
            expiration = 0
        end
        if expiration < 0 then
            return 0
        end

        local newttl = ARGV[2]
        if ARGV[3] == "0" then
            newttl = ARGV[2] + expiration
        end
        redis.call('pexpire', KEYS[1], newttl)
        return 1
    "#;

async fn lease(redis: &impl Redis, sha: &str, script: &str, args: &[&str]) -> Result<bool> {
    let result = redis.evalsha::<_, _, _, i64>(sha, [LOCK], args).await;
    let owned = match result {
        Err(error) if error.kind() == ErrorKind::NoScript => {
            redis.eval(script, [LOCK], args).await?
        }
        result => result?,
    };
    Ok(owned == 1)
}

// The watchdog uses the broker endpoint even when the cursor lives in a separate cache.
async fn watchdog(redis: Option<&RedisService>) -> Result<Option<RedisService>> {
    let Some(url) = crate::config::optional_env_or_dotenv("CELERY_BROKER_URL") else {
        return Ok(redis.cloned());
    };
    let config = crate::config::RedisConfig::from_urls(&url, None)?;
    Ok(Some(crate::startup::redis::shared(&config).await?))
}

pub(crate) async fn sweep(hooks: &CompletionHooks) -> Result<()> {
    let client = watchdog(hooks.mutations.views.redis.as_ref())
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error,"stalled sweep watchdog unavailable");
            None
        });
    let Some(redis) = client.as_ref() else {
        return scan(hooks).await;
    };
    let token = lock_token();
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Milliseconds(300_000))
        .if_absent();
    match redis.set_with(LOCK, &token, options).await {
        Ok(false) => return Ok(()),
        Err(error) => {
            tracing::warn!(%error,"stalled sweep lock unavailable");
            return scan(hooks).await;
        }
        Ok(true) => {}
    }
    let work = scan(hooks);
    tokio::pin!(work);
    let result = loop {
        tokio::select! {
            result = &mut work => break result,
            _ = tokio::time::sleep(Duration::from_secs(60)) => {
                match lease(redis, EXTEND_SHA, EXTEND_SCRIPT, &[&token, "300000", "1"]).await {
                    Ok(false) => break work.await,
                    Ok(true) => {}
                    Err(error) => tracing::warn!(%error, "stalled sweep lease renewal failed"),
                }
            }
        }
    };
    if let Err(error) = lease(redis, RELEASE_SHA, RELEASE_SCRIPT, &[&token]).await {
        tracing::warn!(%error,"stalled sweep lease release failed");
    }
    result
}

struct Window {
    now: NaiveDateTime,
    cutoff: NaiveDateTime,
    oldest: NaiveDateTime,
    heartbeat: TimeDelta,
    check_heartbeat: bool,
    limit: usize,
}

fn number(key: &str, default: i64) -> i64 {
    env_or_dotenv(key)
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
}
impl Window {
    fn at(now: NaiveDateTime) -> Self {
        Self {
            now,
            cutoff: now - TimeDelta::seconds(number("TASK_STALLED_TIMEOUT_SECONDS", 3600)),
            oldest: now - TimeDelta::hours(number("TASK_STALLED_MAX_AGE_HOURS", 24)),
            heartbeat: TimeDelta::seconds(number("TASK_STALLED_HEARTBEAT_TIMEOUT_SECONDS", 1800)),
            check_heartbeat: env_or_dotenv("TASK_STALLED_HEARTBEAT_CHECK_ENABLED").is_some_and(
                |v| matches!(v.to_ascii_lowercase().as_str(), "true" | "1" | "on" | "yes"),
            ),
            limit: number("TASK_STALLED_SCAN_LIMIT", 50).max(0) as usize,
        }
    }
}

#[derive(Deserialize, Debug, Copy, Clone)]
struct Cursor {
    scan_cutoff: NaiveDateTime,
    updated_at: NaiveDateTime,
    subtask_id: i64,
}

async fn load(optional_redis: Option<&RedisService>) -> Result<Option<Cursor>> {
    let Some(redis) = optional_redis else {
        return Ok(None);
    };
    let outcome = timeout(PROBE_TIMEOUT, redis.get::<_, String>(CURSOR)).await;
    // The outer deadline can expire even when Redis already sent its reply.
    let timed_out = i64::from(outcome.is_err());
    let raw = outcome.ok().and_then(|r| r.ok()).flatten();
    Ok(parse_cursor(raw.as_deref(), timed_out != 0))
}

fn parse_cursor(raw: Option<&str>, timed_out: bool) -> Option<Cursor> {
    if timed_out {
        return None;
    }
    let cursor: Cursor = serde_json::from_str(raw?).ok()?;
    (cursor.updated_at <= cursor.scan_cutoff).then_some(cursor)
}

fn stamp(value: NaiveDateTime) -> String {
    value
        .format(if value.nanosecond() / 1000 == 0 {
            "%Y-%m-%d %H:%M:%S"
        } else {
            "%Y-%m-%d %H:%M:%S%.6f"
        })
        .to_string()
}

async fn save(optional_redis: Option<&RedisService>, cursor: Cursor) {
    let Some(redis) = optional_redis else {
        return;
    };
    let payload = json!({
        "scan_cutoff":stamp(cursor.scan_cutoff).replace(' ',"T"),
        "updated_at":stamp(cursor.updated_at).replace(' ',"T"),
        "subtask_id":cursor.subtask_id
    });
    if !matches!(
        timeout(PROBE_TIMEOUT, redis.set(CURSOR, payload.to_string())).await,
        Ok(Ok(()))
    ) {
        tracing::warn!("could not persist stalled task scan cursor");
    }
}

#[derive(Debug, Eq, PartialEq, Ord, PartialOrd)]
struct Candidate {
    updated_at: NaiveDateTime,
    id: i64,
    task_id: i64,
    user_id: i64,
    name: String,
    namespace: String,
}

fn statement(s: &str, w: &Window, cursor: Option<Cursor>) -> Result<String> {
    anyhow::ensure!(
        s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'),
        "invalid shard identifier"
    );
    let t = s.strip_prefix("sub").context("unknown subtask table")?;
    let cutoff = stamp(cursor.map_or(w.cutoff, |c| c.scan_cutoff.min(w.cutoff)));
    let oldest = stamp(w.oldest);
    let after = cursor
        .map(|c| {
            let dt = stamp(c.updated_at);
            format!(
                " AND ({s}.updated_at > '{dt}' OR {s}.updated_at = '{dt}' AND {s}.id > {})",
                c.subtask_id
            )
        })
        .unwrap_or_default();
    Ok(format!(
        "SELECT {s}.task_id AS {s}_task_id, {s}.id AS {s}_id, {t}.user_id AS {t}_user_id, \
         {s}.executor_name AS {s}_executor_name, \
         {s}.executor_namespace AS {s}_executor_namespace, {s}.updated_at AS {s}_updated_at \
         \nFROM {s} INNER JOIN {t} ON {t}.id = {s}.task_id \
         \nWHERE {s}.`role` = 'ASSISTANT' AND {s}.status = 'RUNNING' \
         AND {s}.updated_at <= '{cutoff}' AND {s}.created_at >= '{oldest}' \
         AND {t}.is_active != 0{after} ORDER BY {s}.updated_at ASC, {s}.id ASC \n LIMIT {}",
        w.limit
    ))
}

async fn page(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    w: &Window,
    cursor: Option<Cursor>,
) -> Result<Vec<Candidate>> {
    // Keep one global page, independent of the number of physical shards.
    let mut earliest = BinaryHeap::new();
    for table in task_store.subtask_tables() {
        let sql = statement(&table, w, cursor)?;
        let rows = mysql.fetch_all::<_, _, MysqlRow>(sql, ()).await?;
        for row in rows {
            let candidate = Candidate {
                task_id: row.get_at(0)?,
                id: row.get_at(1)?,
                user_id: row.get_at(2)?,
                name: row.get_at::<Option<String>>(3)?.unwrap_or_default(),
                namespace: row.get_at::<Option<String>>(4)?.unwrap_or_default(),
                updated_at: row.get_at(5)?,
            };
            earliest.push(candidate);
            if earliest.len() > w.limit {
                earliest.pop();
            }
        }
    }
    Ok(earliest.into_sorted_vec())
}

async fn scan(hooks: &CompletionHooks) -> Result<()> {
    let w = Window::at(Local::now().naive_local());
    if w.limit == 0 {
        return Ok(());
    }
    let mut cursor = load(hooks.mutations.views.redis.as_ref()).await?;
    let mut candidates = page(
        &hooks.mutations.views.mysql,
        &hooks.mutations.views.task_store,
        &w,
        cursor,
    )
    .await?;
    if candidates.is_empty() && cursor.is_some() {
        cursor = None;
        candidates = page(
            &hooks.mutations.views.mysql,
            &hooks.mutations.views.task_store,
            &w,
            None,
        )
        .await?;
    }
    for c in &candidates {
        if let Some(reason) = classify(
            hooks.mutations.views.redis.as_ref(),
            &hooks.mutations.executor_manager,
            &w,
            c,
        )
        .await
            && let Err(error) = fail(hooks, c, reason).await
        {
            tracing::warn!(%error,subtask_id=c.id,"stalled task transition failed");
        }
    }
    if let Some(last) = candidates.last() {
        save(
            hooks.mutations.views.redis.as_ref(),
            Cursor {
                scan_cutoff: cursor.map_or(w.cutoff, |c| c.scan_cutoff),
                updated_at: last.updated_at,
                subtask_id: last.id,
            },
        )
        .await;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Streaming {
    subtask_id: i64,
    started_at: DateTime<Utc>,
    last_activity_at: DateTime<Utc>,
}

fn stream_active(raw: Option<&[u8]>, id: i64, since: DateTime<Utc>) -> Option<bool> {
    let Some(raw) = raw else { return Some(false) };
    let state: Streaming = serde_json::from_slice(raw).ok()?;
    if state.subtask_id != id || state.last_activity_at < state.started_at {
        return None;
    }
    if state.last_activity_at == state.started_at {
        return Some(false);
    }
    let tolerance = if since.timestamp_subsec_micros() == 0 {
        TimeDelta::milliseconds(500)
    } else {
        TimeDelta::zero()
    };
    Some(state.last_activity_at >= since - tolerance)
}

async fn inactive(optional_redis: Option<&RedisService>, c: &Candidate) -> Option<bool> {
    let redis = optional_redis?;
    let since = c.updated_at.and_local_timezone(Local).single()?.to_utc();
    let key = format!("chat:task_streaming:{}", c.task_id);
    let snapshot = redis.get::<_, brz_redis::RedisBytes>(&key).await.ok()?;
    if stream_active(snapshot.as_ref().map(AsRef::as_ref), c.id, since)? {
        tracing::info!(
            "[StalledTasks] Exempting subtask task_id={} subtask_id={} reason=execution_evidence pending=false",
            c.task_id,
            c.id
        );
        return Some(false);
    }
    let latest = redis.get::<_, brz_redis::RedisBytes>(&key).await.ok()?;
    Some(latest == snapshot)
}

#[derive(Deserialize)]
struct Health {
    pending: Option<bool>,
    alive: Option<bool>,
}

async fn health(executor_manager: &ExecutorManager, id: i64, endpoint: &str) -> Option<Health> {
    let base = env_or_dotenv("EXECUTOR_MANAGER_URL")
        .unwrap_or_else(|| crate::executor_manager::DEFAULT_EXECUTOR_MANAGER_URL.to_owned());
    let url = format!(
        "{}/executor-manager/tasks/{id}/{endpoint}",
        base.trim_end_matches('/')
    );
    let response = executor_manager
        .archive_http_client()
        .get(url)
        .ok()?
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    if response.status().as_u16() != 200 {
        return None;
    }
    response.json().await.ok()
}

fn missing(payload: &Value) -> bool {
    if payload["status"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case("success"))
    {
        return false;
    }
    matches!(payload["phase"].as_str(), Some("Succeeded" | "Failed"))
        || payload["error_msg"]
            .as_str()
            .is_some_and(|s| s.contains("No pod found for executor"))
}

enum Failure {
    NotStarted,
    Missing,
    Silent,
}
impl Failure {
    fn details(&self) -> (&'static str, &'static str) {
        match self {
            Self::NotStarted => (
                "executor_not_started",
                "任务已进入运行状态但执行器始终未就绪，已判定失败。请重新发起。",
            ),
            Self::Missing => (
                "executor_missing",
                "任务执行器已不存在（Pod 已被回收），无法继续执行。请新建对话重新发起。",
            ),
            Self::Silent => (
                "executor_heartbeat_timeout",
                "任务长时间没有执行事件或执行器心跳，已判定失败。请重新发起。",
            ),
        }
    }
}

async fn classify(
    redis: Option<&RedisService>,
    executor_manager: &ExecutorManager,
    w: &Window,
    c: &Candidate,
) -> Option<Failure> {
    let stale = w.now - c.updated_at >= w.heartbeat;
    if c.name.is_empty() {
        if !stale
            || health(executor_manager, c.task_id, "dispatch-state")
                .await?
                .pending?
        {
            return None;
        }
        return timeout(PROBE_TIMEOUT, inactive(redis, c))
            .await
            .ok()??
            .then_some(Failure::NotStarted);
    }
    if c.name.starts_with("device-")
        || matches!(c.name.as_str(), "inprocess-chat" | "inprocess_chat")
        || c.namespace == "standalone"
    {
        return None;
    }
    if executor_manager
        .executor_address(&c.name, &c.namespace)
        .await
        .as_ref()
        .is_some_and(missing)
    {
        return Some(Failure::Missing);
    }
    if w.check_heartbeat
        && stale
        && !health(executor_manager, c.task_id, "heartbeat")
            .await?
            .alive?
    {
        return Some(Failure::Silent);
    }
    None
}

async fn fail(hooks: &CompletionHooks, c: &Candidate, reason: Failure) -> Result<()> {
    use crate::internal_callback::{
        completion, emitter,
        event::{EventType, ExecutionEvent},
    };
    let redis = hooks
        .mutations
        .views
        .redis
        .as_ref()
        .context("stalled task event delivery requires Redis")?;
    let ctx = hooks.completion(redis);
    // Recheck the owner, RUNNING status and executor under the terminal writer lock.
    let attempt = completion::DeviceAttempt {
        owner_id: c.user_id,
        name: &c.name,
        namespace: &c.namespace,
    };
    let (code, message) = reason.details();
    let Some(committed) = completion::finish_terminal_event(
        &ctx,
        c.task_id,
        c.id,
        "FAILED",
        None,
        Some(message),
        Some(code),
        None,
        None,
        Some(&attempt),
        None,
        false,
    )
    .await?
    else {
        return Ok(());
    };
    let mut event = ExecutionEvent::new(EventType::Error, c.task_id, c.id);
    event.executor_name = (!c.name.is_empty()).then(|| c.name.clone());
    event.executor_namespace = (!c.namespace.is_empty()).then(|| c.namespace.clone());
    event.error = Some(message.to_owned());
    event.error_code = Some(code.to_owned());
    event.status = "FAILED".to_owned();
    emitter::emit_terminal_frames(
        redis,
        &event,
        Some(c.user_id),
        &committed.result.unwrap_or_else(|| json!({})),
        None,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scan_preserves_round_cutoff_and_uses_shard_pair() {
        let now = "2026-01-02T12:00:00".parse::<NaiveDateTime>().unwrap();
        let w = Window {
            now,
            cutoff: now - TimeDelta::hours(1),
            oldest: now - TimeDelta::days(1),
            heartbeat: TimeDelta::minutes(30),
            check_heartbeat: false,
            limit: 50,
        };
        let cursor = Cursor {
            scan_cutoff: now - TimeDelta::hours(2),
            updated_at: now - TimeDelta::hours(3),
            subtask_id: 10,
        };
        let sql = statement("subtasks_0001", &w, Some(cursor)).unwrap();
        assert!(sql.contains("INNER JOIN tasks_0001 ON tasks_0001.id = subtasks_0001.task_id"));
        assert!(sql.contains("updated_at <= '2026-01-02 10:00:00'"));
        assert!(sql.contains("updated_at = '2026-01-02 09:00:00' AND subtasks_0001.id > 10"));
        let sql = statement("subtasks", &w, None).unwrap();
        assert!(sql.contains("updated_at <= '2026-01-02 11:00:00'"));
        assert!(!sql.contains("subtasks.id >"));
        assert!(statement("subtasks;", &w, None).is_err());
    }

    #[test]
    fn activity_requires_matching_attempt_and_valid_timestamps() {
        let since = "2026-01-02T12:00:00Z".parse().unwrap();
        let record = |last: &str| {
            json!({"subtask_id":7,"started_at":"2026-01-02T11:59:58Z","last_activity_at":last})
                .to_string()
        };
        let active = record("2026-01-02T11:59:59.500Z");
        assert_eq!(stream_active(Some(active.as_bytes()), 7, since), Some(true));
        assert_eq!(stream_active(Some(active.as_bytes()), 8, since), None);
        assert_eq!(
            stream_active(
                Some(record("2026-01-02T11:59:59.499Z").as_bytes()),
                7,
                since
            ),
            Some(false)
        );
        assert_eq!(
            stream_active(Some(record("2026-01-02T11:59:57Z").as_bytes()), 7, since),
            None
        );
        assert_eq!(stream_active(Some(b"{}"), 7, since), None);
        assert_eq!(stream_active(None, 7, since), Some(false));
    }

    #[test]
    fn only_confirmed_terminal_pods_are_missing() {
        assert!(!missing(&json!({"status":"SUCCESS","phase":"Failed"})));
        assert!(!missing(&json!({"status":"error","error_msg":"timeout"})));
        assert!(missing(&json!({"phase":"Succeeded"})));
        assert!(missing(
            &json!({"error_msg":"No pod found for executor example"})
        ));
    }

    #[test]
    fn deadline_discards_even_a_valid_cursor() {
        let raw = Some(
            r#"{"updated_at":"2026-01-01T00:00:00","scan_cutoff":"2026-01-02T00:00:00","subtask_id":42}"#,
        );
        assert!(super::parse_cursor(raw, false).is_some());
        assert!(super::parse_cursor(raw, true).is_none());
        assert!(super::parse_cursor(None, false).is_none());
    }
}
