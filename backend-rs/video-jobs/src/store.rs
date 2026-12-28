// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Generation-conditional writes keep replaced or cancelled video attempts terminal.

use super::Poll;
use crate::VideoJobs;
use anyhow::{Context, Result};
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::task_routing::ByTaskId;

#[derive(FromMysqlRow)]
struct Row {
    result: Option<Json<Value>>,
    status: String,
}

// Celery delivers the count before this attempt. Reading the cursor must not
// advance it: provider errors can retry the same delivery before any write.
fn accepts_attempt(status: &str, result: &Value, poll: &Poll) -> bool {
    accepts_cursor(status, result, poll, poll.poll_count)
}

fn accepts_cursor(status: &str, result: &Value, poll: &Poll, cursor: u32) -> bool {
    status == "RUNNING"
        && result.pointer("/video_job/job_id").and_then(Value::as_str) == Some(&poll.job_id)
        && result
            .pointer("/video_job/poll_count")
            .and_then(Value::as_u64)
            .is_some_and(|count| count <= u64::from(cursor))
}

pub async fn claim(state: &VideoJobs, poll: &mut Poll) -> Result<bool> {
    use wegent_task_store::task_store_statements::{subtask_by_id_statement, subtask_column_index};
    let tables = state.task_store.message_edit_tables(poll.task_id).await?;
    let sql =
        subtask_by_id_statement(&tables.subtasks).replacen('?', &poll.subtask_id.to_string(), 1);
    let Some(row) = state
        .mysql
        .fetch_optional::<_, _, MysqlRow>(sql, ())
        .await?
    else {
        return Ok(false);
    };
    let col = |name| subtask_column_index(name).expect("mapped subtask field");
    if row.get_at::<i64>(col("task_id"))? != poll.task_id
        || row.get_at::<i64>(col("user_id"))? != poll.user_id
        || row.get_at::<String>(col("role"))? != "ASSISTANT"
    {
        return Ok(false);
    }
    let result = row
        .get_at::<Option<Json<Value>>>(col("result"))?
        .map_or(Value::Null, |v| v.0);
    if !accepts_attempt(&row.get_at::<String>(col("status"))?, &result, poll) {
        return Ok(false);
    }
    poll.poll_count = poll.poll_count.saturating_add(1);
    Ok(true)
}

pub fn tracking(poll: &Poll, status: &str, progress: i64) -> Value {
    tracking_at(poll, status, progress, chrono::Utc::now())
}

fn tracking_at(
    poll: &Poll,
    status: &str,
    progress: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> Value {
    let mut value = json!({"job_id":poll.job_id,"provider":poll.provider_protocol,"status":status,"progress":progress,"video_block_id":poll.video_block_id,"last_poll_at":wegent_python_compat::py_json::utc_isoformat(now),"poll_count":poll.poll_count,"intent_result":poll.intent_result});
    if let Some(card) = &poll.card_context {
        for key in ["query_url", "card_type", "preview_title", "progress_text"] {
            value[key] = card[key].clone();
        }
    }
    value
}

pub async fn save(
    state: &VideoJobs,
    poll: &Poll,
    status: Option<&str>,
    progress: i64,
    block: Option<&Value>,
    error: Option<&str>,
) -> Result<bool> {
    let tables = state.task_store.table_templates();
    let now = chrono::Utc::now();
    let completed_at = if status.is_some() {
        Some(chrono::Local::now().naive_local())
    } else {
        None
    };
    let updated_at = chrono::Local::now().naive_local();
    let mysql = state.mysql.route(ByTaskId(poll.task_id as u64));
    let updated = mysql.with_transaction(async |tx| {
        let row: Option<Row> = tx.fetch_optional(
            format!("SELECT s.result,s.status FROM {} s JOIN {} t ON t.id=s.task_id WHERE s.id=? AND s.task_id=? AND t.user_id=? AND t.is_active=1 AND s.role='ASSISTANT' FOR UPDATE", tables.subtasks, tables.tasks),
            (poll.subtask_id, poll.task_id, poll.user_id),
        ).await?;
        let Some(row) = row else { return Ok(false) };
        let current = row.result.map_or(Value::Null, |v| v.0);
        // A terminal update can follow a progress write for this same attempt.
        let cursor = if status.is_some() {poll.poll_count} else {poll.poll_count.saturating_sub(1)};
        if !accepts_cursor(&row.status, &current, poll, cursor) {
            return Ok(false);
        }
        let job_status = match status {
            Some("COMPLETED") => "completed",
            Some("FAILED") => "failed",
            Some("CANCELLED") => "cancelled",
            _ => "polling",
        };
        let result = merge(current, &tracking_at(poll, job_status, progress, now), block);
        if let Some(status) = status {
            tx.execute(
                format!("UPDATE {} SET status=?,result=?,error_message=COALESCE(?,error_message),completed_at=?,updated_at=? WHERE id=?", tables.subtasks),
                (status, Json(result), error, completed_at, updated_at, poll.subtask_id),
            ).await?;
        } else {
            tx.execute(
                format!("UPDATE {} SET result=?,updated_at=? WHERE id=?", tables.subtasks),
                (Json(result), updated_at, poll.subtask_id),
            ).await?;
        }
        Ok(true)
    }).await?;
    if updated && status.is_some() {
        let redis = state
            .redis
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("video polling requires Redis"))?;
        let ctx = wegent_execution_completion::CompletionStore {
            dispatch_rejected: false,
            subscription_stream: false,
            task_store: Some(state.task_store.as_ref()),
            mysql: &state.mysql,
            redis,
            tables: wegent_execution_completion::Tables {
                tasks: tables.tasks,
                subtasks: tables.subtasks,
            },
        };
        wegent_execution_completion::persist::update_task_status(
            &ctx,
            poll.task_id,
            poll.subtask_id,
        )
        .await;
    }
    Ok(updated)
}

/// Commit the generation-scoped result and leave an automatic pipeline turn
/// to the terminal delivery worker. Return whether to emit the standalone result.
pub async fn save_video_completion(state: &VideoJobs, poll: &Poll, result: &Value) -> Result<bool> {
    use wegent_execution_completion::{
        delivery::{Delivery, with_delivery_lock},
        persist,
    };
    use wegent_task_store::projection::task_column;

    let redis = state
        .redis
        .as_ref()
        .context("Video polling requires Redis")?;
    let completed_at = chrono::Local::now().naive_local();
    let updated_at = chrono::Local::now().naive_local();
    let tables = state.task_store.message_edit_tables(poll.task_id).await?;
    let (tasks, subtasks) = (tables.tasks.as_str(), tables.subtasks.as_str());
    with_delivery_lock(
        redis,
        poll.subtask_id,
        Delivery::Callback,
        || anyhow::anyhow!("Video terminal delivery lease unavailable"),
        || async {
            // With no event payload the worker can replay only a committed receipt.
            (state.index_poll_completion)(redis.clone(), poll.task_id, poll.subtask_id).await?;
            let mysql = state.mysql.route(ByTaskId(poll.task_id as u64));
            Ok(mysql.with_transaction(async |tx| {
                let task: Option<MysqlRow> = tx.fetch_optional(
                    wegent_task_store::task_store::task_for_update_first_statement(tasks),
                    (poll.task_id,),
                ).await?;
                let Some(task) = task.filter(|task| {
                    wegent_execution_completion::sql::is_active_task(task)
                        && task_column::<i64>(task, "user_id") == Some(poll.user_id)
                }) else { return Ok(false); };
                let row: Option<Row> = tx.fetch_optional(
                    format!("SELECT result,status FROM {subtasks} WHERE id=? AND task_id=? AND role='ASSISTANT' FOR UPDATE"),
                    (poll.subtask_id, poll.task_id),
                ).await?;
                let Some(row) = row else { return Ok(false); };
                if !can_write(&row.status, &row.result.map_or(Value::Null, |value| value.0), poll) {
                    return Ok(false);
                }
                tx.execute(
                    format!("UPDATE {subtasks} SET status='COMPLETED',result=?,completed_at=?,updated_at=? WHERE id=?"),
                    (Json(result), completed_at, updated_at, poll.subtask_id),
                ).await?;
                let advance = persist::update_video_completion_on(
                    tx, tasks, subtasks, task, poll.task_id, poll.subtask_id, poll.message_id, result,
                ).await?;
                Ok(!advance)
            }).await?)
        },
    ).await
}

fn can_write(status: &str, result: &Value, poll: &Poll) -> bool {
    status == "RUNNING"
        && result.pointer("/video_job/job_id").and_then(Value::as_str) == Some(&poll.job_id)
        && result
            .pointer("/video_job/poll_count")
            .and_then(Value::as_u64)
            == Some(poll.poll_count as u64)
}

pub fn merge(mut result: Value, job: &Value, block: Option<&Value>) -> Value {
    if !result.is_object() {
        result = json!({});
    }
    let mut merged = result
        .get("video_job")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Some(map) = job.as_object() {
        for (key, value) in map {
            if !value.is_null() {
                merged[key] = value.clone();
            }
        }
    }
    result["video_job"] = merged.clone();
    let Some(id) = merged["video_block_id"].as_str() else {
        return result;
    };
    let mut blocks = result["blocks"].as_array().cloned().unwrap_or_default();
    let existing = blocks
        .iter()
        .position(|block| block["id"].as_str() == Some(id));
    let previous = existing
        .map(|index| blocks[index].clone())
        .unwrap_or_else(|| json!({}));
    // A claim only updates recovery tracking. A card has its own provider
    // payload, which a generic video placeholder would erase before polling it.
    let mut updated = block.cloned().unwrap_or_else(|| {
        if previous["type"] == "card" {
            previous.clone()
        } else {
            super::poll::video_block(
                id,
                merged["progress"].as_i64().unwrap_or(0),
                "streaming",
                true,
            )
        }
    });
    if block.is_some() {
        let mut combined = previous.as_object().cloned().unwrap_or_default();
        if let Some(map) = updated.as_object() {
            combined.extend(map.clone());
        }
        updated = Value::Object(combined);
        if previous["type"] == "card" && updated["type"] == "card" {
            for key in ["card_data", "card_preview_data"] {
                let mut map = previous[key].as_object().cloned().unwrap_or_default();
                map.extend(updated[key].as_object().cloned().unwrap_or_default());
                updated[key] = Value::Object(map);
            }
        }
    }
    if !previous["timestamp"].is_null() {
        updated["timestamp"] = previous["timestamp"].clone();
    }
    if let Some(index) = existing {
        blocks[index] = updated;
    } else {
        blocks.push(updated);
    }
    result["blocks"] = Value::Array(blocks);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_admits_only_the_active_video_attempt() {
        let poll: Poll = serde_json::from_value(json!({
            "subtask_id": 4, "task_id": 2, "user_id": 1, "job_id": "current",
            "provider_protocol": "seedance", "video_block_id": "block",
            "model_config": {}, "message_id": null, "poll_count": 3
        }))
        .unwrap();
        let mut result = json!({"video_job": {"job_id": "current", "poll_count": 3}});
        assert!(can_write("RUNNING", &result, &poll));
        assert!(accepts_attempt("RUNNING", &result, &poll));
        assert!(!accepts_attempt("RUNNING", &json!({}), &poll));
        assert!(!accepts_attempt("CANCELLED", &result, &poll));
        assert!(!can_write("CANCELLED", &result, &poll));
        result["video_job"]["poll_count"] = 4.into();
        assert!(!accepts_attempt("RUNNING", &result, &poll));
        assert!(!can_write("RUNNING", &result, &poll));
        result["video_job"] = json!({"job_id": "replacement", "poll_count": 3});
        assert!(!can_write("RUNNING", &result, &poll));
    }

    #[test]
    fn progress_update_keeps_provider_card_content() {
        let card = json!({"id":"b","type":"card","timestamp":1,"card_data":{"title":"Research","body":"Keep me"},"card_preview_data":{"cover_url":"https://example.test"}});
        let result = merge(
            json!({"blocks":[card.clone()],"video_job":{"job_id":"generation","video_block_id":"b","progress":5}}),
            &json!({"video_block_id":"b","poll_count":2,"progress":10}),
            None,
        );
        assert_eq!(result["blocks"][0], card);
        assert_eq!(result["video_job"]["poll_count"], 2);
        assert_eq!(result["video_job"]["progress"], 10);
    }

    #[test]
    fn card_refresh_preserves_preview_fields_timestamp_and_started_at() {
        let result = merge(
            json!({"video_job":{"started_at":"old"},"blocks":[{"id":"b","type":"card","timestamp":1,"card_data":{"title":"old"},"card_preview_data":{"cover_url":"https://example.test"}}]}),
            &json!({"video_block_id":"b","started_at":null}),
            Some(&json!({"id":"b","type":"card","timestamp":2,"card_data":{"body":"new"}})),
        );
        assert_eq!(result["video_job"]["started_at"], "old");
        assert_eq!(result["blocks"][0]["timestamp"], 1);
        assert_eq!(
            result["blocks"][0]["card_data"],
            json!({"title":"old","body":"new"})
        );
    }
}
