//! Rebuild the source chat-history cache only when a reused Task has none.
use crate::AppState;
use anyhow::{Context, Result};
use brz_mysql::{FromMysqlCol, Json, MysqlRow};
use brz_redis::{Redis, RedisBytes, SetExpiration, SetOptions};
use serde_json::{Value, json};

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
    app: &AppState,
    tx: &mut brz_mysql::MysqlTransactionService,
    rows: &super::context::SessionRows,
    task: i64,
    previous: &[MysqlRow],
    mut refreshed: std::collections::HashMap<i64, MysqlRow>,
) -> Result<Option<Vec<Value>>> {
    let redis = app
        .redis
        .as_ref()
        .context("Subscription history requires Redis")?;
    let key = format!("chat:history:{task}");
    if let Some(cached) = redis.get::<_, RedisBytes>(&key).await?
        && serde_json::from_slice::<Vec<Value>>(cached.as_ref())
            .is_ok_and(|history| !history.is_empty())
    {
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
    if !messages.is_empty() {
        let limit = super::model::setting("CHAT_HISTORY_MAX_MESSAGES", 50) as usize;
        let start = if limit == 0 {
            0
        } else {
            messages.len().saturating_sub(limit)
        };
        redis
            .set_with(
                &key,
                serde_json::to_string(&messages[start..])?,
                SetOptions::default().with_expiration(SetExpiration::Seconds(
                    super::model::setting("CHAT_HISTORY_EXPIRE_SECONDS", 7200),
                )),
            )
            .await?;
    }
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
    if let Some(cached) = redis.get::<_, RedisBytes>(&key).await?
        && serde_json::from_slice::<Vec<Value>>(cached.as_ref())
            .is_ok_and(|history| !history.is_empty())
    {
        return Ok(());
    }
    entries.sort_by_key(|entry| entry.0);
    let messages = rebuild(
        entries,
        super::model::setting("CHAT_HISTORY_MAX_MESSAGES", 50) as usize,
    );
    if !messages.is_empty() {
        redis
            .set_with(
                &key,
                serde_json::to_string(&messages)?,
                SetOptions::default().with_expiration(SetExpiration::Seconds(
                    super::model::setting("CHAT_HISTORY_EXPIRE_SECONDS", 7200),
                )),
            )
            .await?;
    }
    Ok(())
}

/// Read only the completed history window needed for a cold cache.
#[cfg(test)]
pub(super) async fn load_entries(
    store: &dyn crate::task_store::TaskStore,
    sql: &mut dyn crate::request_sql::RequestSql,
    task: i64,
    user: i64,
    before: i64,
    limit: i64,
) -> Result<Vec<Entry>> {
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
