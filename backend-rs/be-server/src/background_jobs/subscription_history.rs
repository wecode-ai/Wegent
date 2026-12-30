//! Rebuild the source chat-history cache only when a reused Task has none.

use crate::task_store::TaskStore;
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlCol, Json, MysqlRow};
use brz_redis::RedisService;
use brz_redis::{Redis, RedisBytes, SetExpiration, SetOptions};
use serde_json::{Value, json};
use std::sync::Arc;

// Bound the extra history sent with one native execution independently of the
// configured model window. Persisted history and the Redis cache keep their own limits.
pub(super) const REPLAY_BYTE_LIMIT: usize = 100_000;

pub(super) fn retain_replay_messages(mut messages: Vec<Value>) -> Option<Vec<Value>> {
    let total = messages.iter().try_fold(0usize, |total, message| {
        let size = message["content"].as_str().map_or(0, str::len);
        total
            .checked_add(size)
            .filter(|total| *total <= REPLAY_BYTE_LIMIT)
    });
    total?;
    messages.reverse();
    Some(messages)
}

pub(super) async fn initialize(
    optional_redis: Option<&RedisService>,
    tx: &mut brz_mysql::MysqlTransactionService,
    rows: &super::context::SessionRows,
    task: i64,
    previous: &[MysqlRow],
    mut refreshed: std::collections::HashMap<i64, MysqlRow>,
) -> Result<Option<Vec<Value>>> {
    let redis = optional_redis.context("Subscription history requires Redis")?;
    let key = format!("chat:history:{task}");
    let cached = redis.get::<_, RedisBytes>(&key).await?;
    if has_history(cached.as_deref()) {
        return Ok(None);
    }
    // Cold cache: reuse rows refreshed for memory and load the remaining window.
    let mut entries = Vec::with_capacity(previous.len());
    for old in previous {
        let current;
        let row = if old.get_at::<i64>(2)? == task {
            current = rows
                .history_subtask(tx, task, old.get_at(0)?, &mut refreshed)
                .await?;
            &current
        } else {
            // Never re-read inherited rows by id against the child's shard.
            old
        };
        entries.push(entry(row)?);
    }
    entries.sort_by_key(|entry| entry.0);
    let messages = rebuild(entries, 0);
    let limit = super::model::setting("CHAT_HISTORY_MAX_MESSAGES", 50) as usize;
    let start = if limit == 0 {
        0
    } else {
        messages.len().saturating_sub(limit)
    };
    write_rebuilt_history(redis, &key, cached.as_deref(), &messages[start..]).await?;
    Ok(Some(messages))
}

/// `initialize_redis_chat_history` (`task_manager.py:674-727`): when a reused
/// Task has history but the Redis cache is empty, rebuild it from the completed
/// USER prompts and ASSISTANT `result.value`s in `message_id` order.
pub(crate) async fn initialize_from_subtasks<R: brz_redis::Redis>(
    redis: &R,
    task_id: i64,
    mut entries: Vec<Entry>,
) -> anyhow::Result<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let key = format!("chat:history:{task_id}");
    let cached = redis.get::<_, RedisBytes>(&key).await?;
    if has_history(cached.as_deref()) {
        return Ok(());
    }
    entries.sort_by_key(|entry| entry.0);
    let messages = rebuild(
        entries,
        super::model::setting("CHAT_HISTORY_MAX_MESSAGES", 50) as usize,
    );
    write_rebuilt_history(redis, &key, cached.as_deref(), &messages).await
}

fn has_history(cached: Option<&[u8]>) -> bool {
    cached.is_some_and(|value| {
        serde_json::from_slice::<Vec<Value>>(value).is_ok_and(|history| !history.is_empty())
    })
}

async fn write_rebuilt_history<R: Redis>(
    redis: &R,
    key: &str,
    cached: Option<&[u8]>,
    messages: &[Value],
) -> Result<()> {
    if messages.is_empty() {
        return Ok(());
    }
    let value = serde_json::to_string(messages)?;
    let ttl = super::model::setting("CHAT_HISTORY_EXPIRE_SECONDS", 7200);
    if let Some(cached) = cached {
        // Repair the observed value or an expired key, preserving any newer writer.
        let seconds = ttl.to_string();
        let _: i64 = redis
            .eval(
                "local current = redis.call('GET', KEYS[1]); \
                 if current then \
                     if current ~= ARGV[1] then return 0 end \
                 else \
                     redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) \
                     return 1 \
                 end \
                 redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) \
                 return 1",
                [key],
                [cached, value.as_bytes(), seconds.as_bytes()],
            )
            .await?;
    } else {
        redis
            .set_with(
                key,
                value,
                SetOptions::default()
                    .with_expiration(SetExpiration::Seconds(ttl))
                    .if_absent(),
            )
            .await?;
    }
    Ok(())
}

pub(crate) fn group_history_limit() -> i64 {
    match super::model::setting("CHAT_HISTORY_MAX_MESSAGES", 50) {
        0 => i64::MAX,
        limit => i64::try_from(limit).unwrap_or(i64::MAX),
    }
}

/// A group send may revisit the same conversation on every human message.
/// Only read MySQL on a cold cache, and exclude the message just committed.
pub(crate) async fn initialize_group_turn(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    task: i64,
    owner: i64,
    before: i64,
    limit: i64,
) -> Result<()> {
    let Some(redis) = optional_redis else {
        return Ok(());
    };
    let key = format!("chat:history:{task}");
    let cached = redis.get::<_, RedisBytes>(&key).await?;
    if has_history(cached.as_deref()) {
        return Ok(());
    }
    let entries = mysql
        .with_transaction(async |tx| {
            load_entries(task_store.as_ref(), tx, task, owner, before, limit).await
        })
        .await?;
    // load_entries already orders the window. Compare against the value
    // observed before the database read so a concurrent append wins.
    let messages = rebuild(entries, limit as usize);
    write_rebuilt_history(redis, &key, cached.as_deref(), &messages).await
}

/// Read only the completed history window needed for a cold cache.
pub(super) async fn load_entries(
    store: &dyn TaskStore,
    sql: &mut dyn crate::request_sql::RequestSql,
    task: i64,
    user: i64,
    before: i64,
    limit: i64,
) -> brz_mysql::MysqlResult<Vec<Entry>> {
    let rows = store
        .list_subtasks_history_window_on(
            sql,
            task,
            user,
            crate::task_store::SubtaskHistoryWindow {
                limit,
                before_message_id: Some(before),
                summary_checkpoint_only: false,
                selection: wegent_task_store::task_store_history::HistorySelection::Cache,
            },
        )
        .await?;
    let mut entries: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let message = column::<i64>(row, "message_id")?;
            if message >= before {
                return None;
            }
            Some((
                message,
                column::<String>(row, "status")?,
                column::<String>(row, "role")?,
                column::<String>(row, "prompt").unwrap_or_default(),
                column::<Json<Value>>(row, "result")
                    .map(|v| v.0)
                    .unwrap_or(Value::Null),
            ))
        })
        .collect();
    entries.sort_by_key(|entry| entry.0);
    Ok(entries)
}
fn column<T: FromMysqlCol>(row: &MysqlRow, name: &str) -> Option<T> {
    row.get_at::<T>(crate::task_store::subtask_column_index(name)?)
        .ok()
}
pub(crate) type Entry = (i64, String, String, String, Value);

pub(super) fn entry(row: &MysqlRow) -> Result<Entry> {
    Ok((
        column::<i64>(row, "message_id").context("missing history message id")?,
        column::<String>(row, "status").context("missing history status")?,
        column::<String>(row, "role").context("missing history role")?,
        column::<String>(row, "prompt").unwrap_or_default(),
        column::<Json<Value>>(row, "result")
            .map(|v| v.0)
            .unwrap_or(Value::Null),
    ))
}

pub(super) fn recent_dialogue(rows: &[MysqlRow]) -> impl Iterator<Item = Result<Value>> + '_ {
    rows.iter()
        .rev()
        .filter_map(|row| entry(row).map(dialogue_message).transpose())
}

fn dialogue_message((_, status, role, prompt, result): Entry) -> Option<Value> {
    if status != "COMPLETED" {
        return None;
    }
    match role.as_str() {
        "USER" if !prompt.is_empty() => Some(json!({"role":"user","content":prompt})),
        "ASSISTANT" => result["value"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|content| json!({"role":"assistant","content":content})),
        _ => None,
    }
}

pub(crate) fn rebuild(entries: Vec<Entry>, limit: usize) -> Vec<Value> {
    let mut messages: Vec<_> = entries.into_iter().filter_map(dialogue_message).collect();
    if limit > 0 && messages.len() > limit {
        messages.drain(..messages.len() - limit);
    }
    messages
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_completed_content_is_rebuilt_and_recent_messages_are_retained() {
        let entries = vec![
            (
                1,
                "COMPLETED".into(),
                "USER".into(),
                "old".into(),
                Value::Null,
            ),
            (
                2,
                "COMPLETED".into(),
                "ASSISTANT".into(),
                String::new(),
                json!({"value":"answer"}),
            ),
            (
                3,
                "FAILED".into(),
                "ASSISTANT".into(),
                String::new(),
                json!({"value":"partial"}),
            ),
            (
                4,
                "COMPLETED".into(),
                "USER".into(),
                "recent".into(),
                Value::Null,
            ),
        ];
        assert_eq!(
            rebuild(entries, 2),
            vec![
                json!({"role":"assistant","content":"answer"}),
                json!({"role":"user","content":"recent"})
            ]
        );
    }
}
