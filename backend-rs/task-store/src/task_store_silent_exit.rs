//! Persist the system MCP tool's terminal result on the resolved subtask.

use brz_mysql::{Json, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Map, Value};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_python_compat::json_compat::python_json_value;

use crate::task_store_listing::full_subtask_context_columns;
use crate::task_store_projects::task_update_timestamp;
use crate::task_store_statements::subtask_column_index;

/// A committed assistant-subtask status change for the task-run metrics hook.
pub struct SilentExitStatusChange {
    pub created_at: NaiveDateTime,
    pub changed_at: NaiveDateTime,
    pub error_message: Option<String>,
    pub result: Value,
}

/// Reuse the read's shard for the ORM context projection and terminal update.
pub async fn persist(
    mysql: &brz_mysql::MysqlService,
    table: &str,
    row: MysqlRow,
    subtask_id: i64,
    reason: &str,
) -> MysqlResult<Option<SilentExitStatusChange>> {
    mysql
        .with_transaction(async |tx| {
            persist_in_transaction(tx, table, row, subtask_id, reason).await
        })
        .await
}

async fn persist_in_transaction(
    mysql: &mut impl MysqlTransaction,
    table: &str,
    row: MysqlRow,
    subtask_id: i64,
    reason: &str,
) -> MysqlResult<Option<SilentExitStatusChange>> {
    // The Source loads contexts with the subtask before applying the update.
    let contexts = format!(
        "SELECT {} \nFROM subtask_contexts \nWHERE subtask_contexts.subtask_id IN ({subtask_id}) \
         ORDER BY subtask_contexts.id ASC",
        full_subtask_context_columns()
    );
    let _: Vec<MysqlRow> = mysql.fetch_all(&contexts, ()).await?;

    let column = |name| subtask_column_index(name).expect("column in full subtask projection");
    let existing = row.get_at::<Option<Json<Value>>>(column("result"))?;
    let mut result = match existing.map(|result| result.0) {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(result)) => result,
        Some(value) if !brz_json::adapters::python_truthy(&value) => Map::new(),
        Some(_) => {
            return Err(MysqlError::InvalidQuery {
                reason: "subtask result is not an object".into(),
            });
        }
    };
    result.insert("silent_exit".into(), Value::Bool(true));
    result.insert(
        "silent_exit_reason".into(),
        Value::String(reason.to_owned()),
    );

    let completed_at = task_update_timestamp();
    let updated_at = task_update_timestamp();
    let status_changed =
        row.get_at::<Option<String>>(column("status"))?.as_deref() != Some("COMPLETED");
    let mut fields = Vec::new();
    if status_changed {
        fields.push("status='COMPLETED'".to_owned());
    }
    if row.get_at::<Option<i64>>(column("progress"))? != Some(100) {
        fields.push("progress=100".to_owned());
    }
    let result = Value::Object(result);
    let result_json = python_json_value(&result);
    for (column, value) in [
        ("result", result_json.as_str()),
        ("updated_at", updated_at.as_str()),
        ("completed_at", completed_at.as_str()),
    ] {
        fields.push(format!("{column}={}", quote_sql_literal(value)));
    }
    let sql = format!(
        "UPDATE {table} SET {} WHERE {table}.id = {subtask_id}",
        fields.join(", ")
    );
    let changed_at = chrono::Local::now().naive_local();
    // PyMySQL sends the ORM flush as a text query with escaped literals.
    mysql.execute(&sql, ()).await?;
    let assistant = row
        .get_at::<Option<String>>(column("role"))
        .is_ok_and(|role| matches!(role.as_deref(), None | Some("ASSISTANT")));
    let created_at = row
        .get_at::<Option<NaiveDateTime>>(column("created_at"))
        .ok()
        .flatten();
    Ok(created_at
        .filter(|_| status_changed && assistant)
        .map(|created_at| SilentExitStatusChange {
            created_at,
            changed_at,
            error_message: row
                .get_at::<Option<String>>(column("error_message"))
                .ok()
                .flatten(),
            result,
        }))
}
