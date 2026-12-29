// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Response cancellation holds task and assistant locks across the terminal writes.
//! The intent inhibits cleanup but only a committed transaction can notify a stream.
use super::*;
use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction};
use brz_redis::Redis;
use wegent_backend_persistence::{sql_support::quote_sql_literal, task_routing::ByTaskId};
use wegent_task_store::task_store::MessageEditTables;
use wegent_task_store::task_store_statements::{
    active_task_owned_labeled_statement, subtask_by_id_labeled_refresh_statement,
    subtask_projection, task_by_id_labeled_refresh_statement,
};

pub(super) async fn owned_task(
    state: &ResponsesState,
    t: &str,
    id: i64,
    user: i32,
) -> MysqlResult<Option<repo::TaskRow>> {
    let sql = active_task_owned_labeled_statement(t)
        .replacen('?', &id.to_string(), 1)
        .replacen('?', &user.to_string(), 1);
    let row: Option<MysqlRow> = state
        .mysql
        .route(ByTaskId(id as u64))
        .fetch_optional(sql, ())
        .await?;
    row.as_ref()
        .map(repo::TaskRow::from_labeled_row)
        .transpose()
}
pub(super) async fn active_task(
    state: &ResponsesState,
    id: i64,
) -> MysqlResult<Option<repo::TaskRow>> {
    let row = state.task_store.get_active_task_any_owner(id).await?;
    row.as_ref()
        .map(repo::TaskRow::from_labeled_row)
        .transpose()
}
pub(super) async fn member(state: &ResponsesState, id: i64, user: i32) -> MysqlResult<bool> {
    let Some(task) = active_task(state, id).await? else {
        return Ok(false);
    };
    if task.user_id == user {
        return Ok(true);
    }
    repo::is_approved_member(&state.mysql, id, user).await
}

const ABORT: &str = "
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
";
const FINALIZE: &str = "
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], 'true', 'EX', ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[2])
return 1
";

struct Intent<'a> {
    redis: &'a brz_redis::RedisService,
    key: String,
    token: String,
}
impl<'a> Intent<'a> {
    async fn prepare(state: &'a ResponsesState, id: i64) -> MysqlResult<Option<Self>> {
        let uuid = wegent_identity::wework_auth_tokens::uuid4_hex()
            .map_err(|_| invalid("cancel intent generation failed"))?;
        let token = uuid.replace('-', "");
        let Some(redis) = state.redis.as_ref() else {
            return Ok(None);
        };
        let intent = Self {
            redis,
            key: format!("chat:cancel-intent:{id}"),
            token,
        };
        if redis
            .set(intent.key.as_str(), intent.token.as_str())
            .await
            .is_err()
        {
            intent.abort().await;
            return Ok(None);
        }
        Ok(Some(intent))
    }
    async fn abort(self) {
        let _: brz_redis::RedisResult<i64> = self.redis.eval(ABORT, [self.key], [self.token]).await;
    }
    async fn finalize(self, id: i64) {
        let result: brz_redis::RedisResult<i64> = self
            .redis
            .eval(
                FINALIZE,
                [format!("chat:cancel:{id}"), self.key],
                [self.token, "300".to_owned()],
            )
            .await;
        if result.is_err() {
            tracing::warn!("response cancellation notification failed")
        }
    }
}
const STALE: &str = "response cancellation lost the terminal transition";
fn invalid(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: reason.into(),
    }
}
fn can_finish(row: &repo::SubtaskRow, id: i64, task: i64, user: i32) -> bool {
    row.id == id
        && row.task_id == task
        && row.user_id == user
        && row.role == "ASSISTANT"
        && RUNNING_ASSISTANT_STATUSES.contains(&row.status.as_str())
}
macro_rules! clock {
    ($site:literal) => {
        chrono::Local::now().naive_local()
    };
}

pub(super) async fn cancel(
    state: &ResponsesState,
    tables: &MessageEditTables,
    task: &repo::TaskRow,
    user: i32,
) -> Result<(), HttpError> {
    let id = task.id;
    let s = &tables.subtasks;
    let t = &tables.tasks;
    let db = state.mysql.route(ByTaskId(id as u64));
    let sql = format!(
        "SELECT {} FROM {s} WHERE {s}.task_id = {id} AND {s}.user_id = {user} AND {s}.`role` = 'ASSISTANT' AND {s}.status IN ('PENDING', 'RUNNING') ORDER BY {s}.id DESC LIMIT 1",
        subtask_projection(s)
    );
    let Some(row): Option<MysqlRow> = db.fetch_optional(sql, ()).await.map_err(internal)? else {
        return Ok(());
    };
    let subtask_id = row.get_at::<i64>(0).map_err(internal)?;
    let content =
        wegent_execution_runtime::stream_state::streaming_content(state.redis.as_ref(), subtask_id)
            .await
            .unwrap_or_default();
    let result = json!({"value":&content});
    let mut intent = None;
    let outcome = db
        .with_transaction(async |tx| {
            let task_sql = task_by_id_labeled_refresh_statement(t).replace('?', &id.to_string());
            let sub_sql =
                subtask_by_id_labeled_refresh_statement(s).replace('?', &subtask_id.to_string());
            let locked: MysqlRow = tx
                .fetch_optional(format!("{task_sql} FOR UPDATE"), ())
                .await?
                .ok_or_else(|| invalid(STALE))?;
            let fresh = repo::TaskRow::from_labeled_row(&locked)?;
            let running: MysqlRow = tx
                .fetch_optional(format!("{sub_sql} FOR UPDATE"), ())
                .await?
                .ok_or_else(|| invalid(STALE))?;
            if fresh.id != id
                || fresh.user_id != task.user_id
                || !can_finish(
                    &repo::SubtaskRow::from_labeled_row(&running)?,
                    subtask_id,
                    id,
                    user,
                )
            {
                return Err(invalid(STALE));
            }
            intent = Intent::prepare(state, subtask_id).await?;
            let completed = clock!("subtask.completed");
            let updated = clock!("subtask.updated");
            let status_updated = clock!("task.status.updated");
            let status_completed = clock!("task.status.completed");
            let payload = dump_cancelled_task(
                &fresh,
                &TaskWrite::ChatShell {
                    subtask_id,
                    partial_content: &content,
                },
                &status_updated.format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
                &status_completed.format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
            );
            let task_updated = clock!("task.json.updated");
            let changed = clock!("task.metrics.terminal_changed");
            let subtask_sql = format!(
                "UPDATE {s} SET status='COMPLETED', progress=100, result={}, \
             updated_at='{}', completed_at='{}' WHERE {s}.id = {subtask_id}",
                json_literal(&python_json_value(&result)),
                updated.format("%Y-%m-%d %H:%M:%S%.6f"),
                completed.format("%Y-%m-%d %H:%M:%S%.6f"),
            );
            tx.execute(subtask_sql, ()).await?;
            let task_sql = format!(
                "UPDATE {t} SET json={}, updated_at='{}' WHERE {t}.id = {id}",
                json_literal(&payload),
                task_updated.format("%Y-%m-%d %H:%M:%S%.6f"),
            );
            tx.execute(task_sql, ()).await?;
            Ok((running, changed))
        })
        .await;
    let (running, changed) = match outcome {
        Ok(committed) => committed,
        Err(MysqlError::InvalidQuery { reason }) if reason == STALE => return Ok(()),
        Err(error) => {
            if let Some(intent) = intent {
                intent.abort().await;
            }
            return Err(internal(error));
        }
    };
    publish_subtask_metric(state, &running, subtask_id, &result, changed).await;
    if let Some(intent) = intent {
        intent.finalize(subtask_id).await;
    }
    state
        .task_store
        .refresh_task(id, i64::from(task.user_id))
        .await
        .map_err(internal)?;
    let projection = wegent_task_store::task_store_statements::subtask_refresh_projection(s);
    let _: Option<MysqlRow> = db
        .fetch_optional(
            format!("SELECT {projection} FROM {s} WHERE {s}.id = {subtask_id}"),
            (),
        )
        .await
        .map_err(internal)?;
    crate::auth::reload_current_user(&state.mysql, user)
        .await
        .map_err(internal)?;
    Ok(())
}

// PyMySQL escapes double quotes in the serialized JSON as well.
fn json_literal(value: &str) -> String {
    quote_sql_literal(value).replace('"', "\\\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_completion_that_won_during_stream_read_is_preserved() {
        let mut row = repo::SubtaskRow {
            id: 11,
            task_id: 7,
            user_id: 3,
            role: "ASSISTANT".into(),
            status: "PENDING".into(),
            result: None,
        };
        for state in ["PENDING", "RUNNING"] {
            row.status = state.into();
            assert!(can_finish(&row, 11, 7, 3));
            assert!(!can_finish(&row, 11, 7, 4));
            assert!(!can_finish(&row, 11, 8, 3));
        }
        for state in ["COMPLETED", "CANCELLED", "FAILED"] {
            row.status = state.into();
            assert!(!can_finish(&row, 11, 7, 3));
        }
    }

    #[test]
    fn refresh_qualifies_all_subtask_columns_without_aliases() {
        let projection =
            wegent_task_store::task_store_statements::subtask_refresh_projection("subtasks");
        assert_eq!(projection.matches("subtasks.").count(), 23);
        assert!(projection.contains("subtasks.`role`"));
        assert!(!projection.contains(" AS "));
    }
}
