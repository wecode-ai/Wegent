// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::task_store::TaskStore;
use crate::task_store::{
    subtask_by_id_labeled_refresh_statement, subtask_by_id_statement, subtask_column_index,
    subtask_projection, task_projection,
};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use std::sync::Arc;
use wegent_backend_persistence::task_routing::ByTaskId;

pub(super) struct Message {
    pub(super) result: Value,
    table: String,
    sequence: i64,
}

fn index(field: &str) -> usize {
    subtask_column_index(field).expect("mapped subtask field")
}

pub(super) async fn load(
    pool: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    b: &CorrectionRequest,
    uid: i64,
) -> Result<Message, FastApiError> {
    let tables = task_store
        .message_edit_tables(b.task_id)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let t = tables.tasks;
    let mysql = pool.route(ByTaskId(b.task_id as u64));
    let owner_sql = format!(
        "SELECT {} FROM {t} WHERE {t}.id = ? AND {t}.kind = 'Task' AND {t}.is_active IN (1) AND {t}.user_id = ? LIMIT 1",
        task_projection(&t)
    );
    let owner: Option<MysqlRow> = mysql
        .fetch_optional(owner_sql, (b.task_id, uid))
        .await
        .map_err(|_| FastApiError::unhandled())?;
    if owner.is_none()
        && !wegent_access::task_membership::is_approved_member(pool, b.task_id, uid)
            .await
            .map_err(|_| FastApiError::unhandled())?
    {
        return Err(FastApiError::not_found("Task not found"));
    }
    let row: MysqlRow = mysql
        .fetch_optional(subtask_by_id_statement(&tables.subtasks), (b.message_id,))
        .await
        .map_err(|_| FastApiError::unhandled())?
        .ok_or_else(|| FastApiError::not_found("AI message not found"))?;
    if row
        .get_at::<i64>(index("task_id"))
        .map_err(|_| FastApiError::unhandled())?
        != b.task_id
        || row
            .get_at::<String>(index("role"))
            .map_err(|_| FastApiError::unhandled())?
            != "ASSISTANT"
    {
        return Err(FastApiError::not_found("AI message not found"));
    }
    let result = row
        .get_at::<Option<Json<Value>>>(index("result"))
        .map_err(|_| FastApiError::unhandled())?
        .map(|v| v.0)
        .filter(Value::is_object)
        .unwrap_or(json!({}));
    Ok(Message {
        table: tables.subtasks,
        sequence: row
            .get_at(index("message_id"))
            .map_err(|_| FastApiError::unhandled())?,
        result,
    })
}

impl Message {
    pub(super) async fn history(
        &self,
        mysql: &MysqlService,
        task: i64,
    ) -> Result<Vec<Value>, FastApiError> {
        let mut history = Vec::new();
        if self.sequence <= 1 {
            return Ok(history);
        }
        let t = &self.table;
        let sql = format!(
            "SELECT {} FROM {t} WHERE {t}.task_id = ? AND {t}.message_id < ? AND {t}.status = 'COMPLETED' ORDER BY {t}.message_id ASC",
            subtask_projection(t)
        );
        let rows: Vec<MysqlRow> = mysql
            .route(ByTaskId(task as u64))
            .fetch_all(sql, (task, self.sequence))
            .await
            .map_err(|_| FastApiError::unhandled())?;
        for row in rows {
            let role = row
                .get_at::<String>(index("role"))
                .map_err(|_| FastApiError::unhandled())?;
            let content = match role.as_str() {
                "USER" => row
                    .get_at::<Option<String>>(index("prompt"))
                    .map_err(|_| FastApiError::unhandled())?
                    .unwrap_or_default(),
                "ASSISTANT" => {
                    let result = row
                        .get_at::<Option<Json<Value>>>(index("result"))
                        .map_err(|_| FastApiError::unhandled())?
                        .map(|v| v.0)
                        .unwrap_or_default();
                    result
                        .as_str()
                        .or_else(|| result["value"].as_str())
                        .unwrap_or_default()
                        .to_owned()
                }
                _ => continue,
            };
            history.push(json!({"role":role.to_ascii_lowercase(),"content":content}));
        }
        Ok(history)
    }

    pub(super) async fn save(
        mut self,
        pool: &MysqlService,
        b: &CorrectionRequest,
        model: &str,
        evaluation: &Value,
    ) -> Result<(), FastApiError> {
        let corrected = chrono::Utc::now().naive_utc();
        let timestamp = if corrected.and_utc().timestamp_subsec_micros() == 0 {
            corrected.format("%FT%TZ")
        } else {
            corrected.format("%FT%T%.6fZ")
        }
        .to_string();
        let mut correction = json!({"model_id":b.correction_model_id,"model_name":model});
        correction
            .as_object_mut()
            .unwrap()
            .extend(evaluation.as_object().unwrap().clone());
        correction["corrected_at"] = json!(timestamp);
        self.result["correction"] = correction;
        let updated = chrono::Local::now().naive_local();
        let mysql = pool.route(ByTaskId(b.task_id as u64));
        let t = &self.table;
        let sql = format!("UPDATE {t} SET result=?, updated_at=? WHERE {t}.id = ?");
        let encoded = python_json_value(&self.result);
        mysql
            .with_transaction(async |tx| {
                tx.execute(sql, (encoded, updated, b.message_id)).await?;
                Ok(())
            })
            .await
            .map_err(|_| FastApiError::unhandled())?;
        let _: Option<MysqlRow> = mysql
            .fetch_optional(subtask_by_id_labeled_refresh_statement(t), (b.message_id,))
            .await
            .map_err(|_| FastApiError::unhandled())?;
        Ok(())
    }
}
