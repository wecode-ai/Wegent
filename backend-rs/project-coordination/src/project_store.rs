// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Shared, transactional persistence for the polymorphic project rows.

use std::collections::BTreeMap;

use brz_mysql::MysqlExecutor;
use brz_mysql::{
    FromMysqlRow, Json, Mysql, MysqlResult, MysqlTransaction, MysqlValue, MysqlValueWriter,
};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};

/// Automation writes fence existing rows by primary key, locks and versions.
/// A waiting record lock at REPEATABLE READ can inherit the gap on an InnoDB
/// page split and block the very candidate insert holding the rule lock.
pub fn automation_write_options() -> brz_mysql::MysqlTransactionOptions {
    brz_mysql::MysqlTransactionOptions::default()
        .with_isolation_level(brz_mysql::MysqlIsolationLevel::ReadCommitted)
}
pub mod scheduled;

pub const UNSET: &str = "1970-01-01 00:00:01";
pub const LIVE: &str =
    "(deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))";
pub const COLUMNS: &str = "id, resource_type, COALESCE(cloud_project_id,'') AS cloud_project_id, COALESCE(parent_id,'') AS parent_id, COALESCE(loop_item_id,'') AS loop_item_id, COALESCE(name,'') AS name, COALESCE(project_key,'') AS project_key, COALESCE(next_item_number,1) AS next_item_number, COALESCE(local_project_id,0) AS local_project_id, COALESCE(assignee_user_id,0) AS assignee_user_id, COALESCE(assignee_team_id,0) AS assignee_team_id, COALESCE(priority,'') AS priority, COALESCE(title,'') AS title, COALESCE(description,'') AS description, COALESCE(status,'') AS status, COALESCE(source,'') AS source, COALESCE(created_by_user_id,0) AS created_by_user_id, COALESCE(user_id,0) AS user_id, COALESCE(task_user_id,0) AS task_user_id, COALESCE(task_id,'') AS task_id, COALESCE(task_title,'') AS task_title, COALESCE(device_id,'') AS device_id, COALESCE(backend_task_id,0) AS backend_task_id, COALESCE(assignee_agent_id,'') AS assignee_agent_id, COALESCE(metadata,JSON_OBJECT()) AS metadata, due_at, COALESCE(version,1) AS version";

#[derive(Clone, Debug, FromMysqlRow)]
pub struct Node {
    pub id: String,
    pub resource_type: String,
    pub cloud_project_id: String,
    pub parent_id: String,
    pub loop_item_id: String,
    pub name: String,
    pub project_key: String,
    pub next_item_number: i64,
    pub local_project_id: i64,
    pub assignee_user_id: i64,
    pub assignee_team_id: i64,
    pub priority: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub source: String,
    pub created_by_user_id: i64,
    pub user_id: i64,
    pub task_user_id: i64,
    pub task_id: String,
    pub task_title: String,
    pub device_id: String,
    pub backend_task_id: i64,
    pub assignee_agent_id: String,
    pub metadata: Json<Value>,
    pub due_at: Option<NaiveDateTime>,
    pub version: i64,
}

impl Node {
    pub fn meta(&self) -> Value {
        if self.metadata.0.is_object() {
            self.metadata.0.clone()
        } else {
            json!({})
        }
    }

    pub fn unresolved(&self) -> bool {
        self.status == "skipped"
            && self.metadata.0["execution_target"]["reason"]
                .as_str()
                .unwrap_or(&self.description)
                .to_lowercase()
                .contains("binding")
    }
}

pub fn id() -> String {
    let mut bytes = [0; 8];
    getrandom::getrandom(&mut bytes).expect("system randomness");
    (u64::from_le_bytes(bytes) % 9_000_000_000_000_000_000 + 1).to_string()
}

pub fn iso(now: NaiveDateTime) -> String {
    now.format("%Y-%m-%dT%H:%M:%S%.f").to_string()
}

// Keep the ordinary event index separate from webhook worker ownership.
pub fn subscription_rule_path(event: &str, subscription: &str) -> String {
    format!("event-rule:{event}:{subscription}")
}

// Task events can be selected before the internal hook exists. Both explicitly
// scoped and implicit rules have an empty path, including project-owned rules.
pub const TASK_RULE_PATH: &str = "(path IS NULL OR path='')";

/// Index ordinary receipts for the existing hybrid worker, outside the
/// shared GitHub range. Keep in sync with project_event_queue.py.
pub fn ordinary_event_key(public_id: &str) -> String {
    format!("evt:py:0:{public_id}")
}

/// Read both naive UTC and offset-aware metadata written by Python and Rust.
pub fn parse_iso_datetime(value: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
        .ok()
        .or_else(|| {
            chrono::DateTime::parse_from_rfc3339(value)
                .ok()
                .map(|value| value.naive_utc())
        })
}

pub async fn get(mysql: &impl Mysql, kind: &str, id: &str) -> MysqlResult<Option<Node>> {
    let mut query = mysql;
    get_on(&mut query, kind, id).await
}

pub async fn get_on(
    query: &mut impl MysqlExecutor,
    kind: &str,
    id: &str,
) -> MysqlResult<Option<Node>> {
    query
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type=?"),
            (id, kind),
        )
        .await
}

pub async fn locked(
    tx: &mut impl MysqlTransaction,
    kind: &str,
    id: &str,
) -> MysqlResult<Option<Node>> {
    tx.fetch_optional(
        format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type=? FOR UPDATE"),
        (id, kind),
    )
    .await
}

/// Provider-owned Issues can have no index; avoid range-locking an absent key.
pub async fn locked_existing(
    tx: &mut impl MysqlTransaction,
    kind: &str,
    id: &str,
) -> MysqlResult<Option<Node>> {
    let present: Option<(String,)> = tx
        .fetch_optional(
            "SELECT id FROM loop_items WHERE id=? AND resource_type=?",
            (id, kind),
        )
        .await?;
    if present.is_none() {
        return Ok(None);
    }
    locked(tx, kind, id).await
}

#[derive(Debug, FromMysqlRow)]
struct Column {
    column_name: String,
    is_nullable: String,
    data_type: String,
}

/// Insertable column metadata for reuse by writes in the same transaction.
pub struct InsertColumns(Vec<Column>);

impl InsertColumns {
    pub async fn load(tx: &mut impl MysqlTransaction) -> MysqlResult<Self> {
        let columns = tx.fetch_all(
            "SELECT CAST(COLUMN_NAME AS CHAR) AS column_name, CAST(IS_NULLABLE AS CHAR) AS is_nullable, CAST(DATA_TYPE AS CHAR) AS data_type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='loop_items' AND GENERATION_EXPRESSION='' ORDER BY ORDINAL_POSITION", ()
        ).await?;
        Ok(Self(columns))
    }

    pub async fn insert(
        &self,
        tx: &mut impl MysqlTransaction,
        kind: &str,
        values: Value,
    ) -> MysqlResult<String> {
        insert_with_conflict_clause(tx, &self.0, kind, values, "").await
    }

    pub async fn insert_once(
        &self,
        tx: &mut impl MysqlTransaction,
        kind: &str,
        values: Value,
    ) -> MysqlResult<()> {
        insert_with_conflict_clause(tx, &self.0, kind, values, " ON DUPLICATE KEY UPDATE id=id")
            .await?;
        Ok(())
    }
}

#[derive(Clone)]
enum Arg {
    Null,
    Int(i64),
    Text(String),
}

impl MysqlValue for Arg {
    fn write(self, writer: &mut MysqlValueWriter) -> MysqlResult<()> {
        match self {
            Self::Null => Option::<String>::None.write(writer),
            Self::Int(v) => v.write(writer),
            Self::Text(v) => v.write(writer),
        }
    }
    fn encoded_size_hint(&self) -> usize {
        match self {
            Self::Null => 0,
            Self::Int(v) => v.encoded_size_hint(),
            Self::Text(v) => v.encoded_size_hint(),
        }
    }
}

/// Respect the same nullable-vs-sentinel adapter as Python's LoopNode hooks.
/// In particular, nullable unique public_id/project_key/storage_prefix must
/// remain NULL; an empty string would create collisions between unrelated rows.
/// Generated columns are database-owned and must never appear in INSERTs.
pub async fn insert(
    tx: &mut impl MysqlTransaction,
    kind: &str,
    values: Value,
) -> MysqlResult<String> {
    InsertColumns::load(tx)
        .await?
        .insert(tx, kind, values)
        .await
}

pub async fn insert_once(
    tx: &mut impl MysqlTransaction,
    kind: &str,
    values: Value,
) -> MysqlResult<()> {
    InsertColumns::load(tx)
        .await?
        .insert_once(tx, kind, values)
        .await
}

/// A terminal report belongs to one attempt. Keep it out of both the bounded
/// queue envelope and the public timeline. A late delivery can refine it only
/// under the original project and Issue, in the execution's transaction.
pub async fn save_member_result(
    tx: &mut impl MysqlTransaction,
    project: &str,
    issue: &str,
    execution_id: i64,
    result: &str,
) -> MysqlResult<()> {
    save_execution_data(
        tx,
        project,
        issue,
        &format!("execution-result-{execution_id}"),
        "execution_result",
        &json!({"result":result}),
    )
    .await
}

/// Private JSON resources are addressed by their own domain and the owning
/// Issue. Keep immutable inputs separate from the frequently updated round.
pub async fn save_execution_data(
    tx: &mut impl MysqlTransaction,
    project: &str,
    issue: &str,
    id: &str,
    kind: &str,
    data: &Value,
) -> MysqlResult<()> {
    tx.execute(
        "INSERT INTO loop_items (id,resource_type,project_space,cloud_project_id,loop_item_id,description,
           next_item_number,sort_order,assignee_agent_id,metadata,version,created_at,updated_at)
         VALUES (?,?,'default',?,?,'',1,0,'',?,1,NOW(6),NOW(6))
         ON DUPLICATE KEY UPDATE metadata=IF(resource_type IN ('execution_result','model_turn') AND resource_type=VALUES(resource_type)
           AND cloud_project_id=VALUES(cloud_project_id) AND loop_item_id=VALUES(loop_item_id),VALUES(metadata),metadata)",
        (id,kind,project,issue,Json(data))
    ).await?;
    Ok(())
}

async fn insert_with_conflict_clause(
    tx: &mut impl MysqlTransaction,
    columns: &[Column],
    kind: &str,
    values: Value,
    conflict_clause: &str,
) -> MysqlResult<String> {
    let now = database_timestamp(Utc::now().naive_utc())
        .format("%Y-%m-%d %H:%M:%S%.f")
        .to_string();
    let mut row = BTreeMap::from([
        ("id".to_string(), json!(id())),
        ("resource_type".into(), json!(kind)),
        ("project_space".into(), json!("default")),
        ("description".into(), json!("")),
        ("assignee_agent_id".into(), json!("")),
        ("sort_order".into(), json!(0)),
        ("sequence_number".into(), json!(0)),
        ("next_item_number".into(), json!(1)),
        ("metadata".into(), json!({})),
        ("version".into(), json!(1)),
        ("created_at".into(), json!(now)),
        ("updated_at".into(), json!(now)),
    ]);
    if let Value::Object(values) = values {
        row.extend(values);
    }
    let id = row["id"].as_str().unwrap_or_default().to_owned();
    let mut args = Vec::with_capacity(columns.len());
    let names: Vec<_> = columns
        .iter()
        .map(|column| format!("`{}`", column.column_name))
        .collect();
    for column in columns {
        let value = row.get(&column.column_name);
        args.push(match value {
            Some(Value::Null) | None if column.is_nullable == "YES" => Arg::Null,
            Some(Value::String(value))
                if column.column_name == "cloud_project_id"
                    && column.is_nullable == "YES"
                    && value.is_empty() =>
            {
                Arg::Null
            }
            Some(Value::String(value)) => Arg::Text(value.clone()),
            Some(Value::Number(value)) => Arg::Int(value.as_i64().unwrap_or(0)),
            Some(Value::Bool(value)) => Arg::Int(i64::from(*value)),
            Some(Value::Object(_) | Value::Array(_)) => Arg::Text(value.unwrap().to_string()),
            _ => match column.data_type.as_str() {
                "datetime" | "timestamp" => Arg::Text(UNSET.into()),
                "tinyint" | "smallint" | "mediumint" | "int" | "bigint" | "float" | "double"
                | "decimal" => Arg::Int(0),
                "json" => Arg::Text("{}".into()),
                _ => Arg::Text(String::new()),
            },
        });
    }
    let placeholders = vec!["?"; columns.len()].join(",");
    tx.execute(
        format!(
            "INSERT INTO loop_items ({}) VALUES ({placeholders}){conflict_clause}",
            names.join(",")
        ),
        args,
    )
    .await?;
    Ok(id)
}

pub fn new_run(
    rule: &Node,
    trigger: &str,
    scheduled_for: NaiveDateTime,
    public_id: Option<&str>,
) -> Value {
    json!({"public_id":public_id,"cloud_project_id":rule.cloud_project_id,"parent_id":rule.id,
        "assignee_agent_id":rule.assignee_agent_id,"source":trigger,"status":"pending",
        "created_by_user_id":rule.created_by_user_id,"metadata":{"trigger":trigger,
        "timezone":rule.metadata.0["timezone"].as_str().unwrap_or("Asia/Shanghai"),
        "scheduled_for":iso(scheduled_for),"workday_only":trigger=="scheduled" && rule.metadata.0["workday_only"]==true,"error":null}})
}

pub fn status_name(project: &Node, status: &str) -> String {
    if let Some(statuses) = project.metadata.0["board_config"]["statuses"].as_array() {
        return statuses
            .iter()
            .find(|value| value["id"] == status)
            .and_then(|v| v["name"].as_str())
            .unwrap_or("")
            .into();
    }
    default_status_name(status).into()
}

pub fn default_status_name(status: &str) -> &'static str {
    match status {
        "inbox" => "收集箱",
        "pending" => "待开始",
        "in_progress" => "进行中",
        "in_review" => "待确认",
        "completed" => "已完成",
        _ => "",
    }
}

pub fn new_uuid() -> String {
    let mut bytes = [0; 16];
    getrandom::getrandom(&mut bytes).expect("system randomness");
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let hex = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

const DATABASE_OFFSET: chrono::Duration = chrono::Duration::hours(8);
pub const DATABASE_NOW_SQL: &str = "DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 8 HOUR)";

/// Encode a UTC instant using the same database-session convention as reads.
pub fn database_timestamp(value: chrono::NaiveDateTime) -> chrono::NaiveDateTime {
    value + DATABASE_OFFSET
}

pub fn utc_timestamp(value: chrono::NaiveDateTime) -> chrono::NaiveDateTime {
    value - DATABASE_OFFSET
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_fit_signed_database_keys_and_are_nonzero() {
        for _ in 0..32 {
            assert!((1..=i64::MAX).contains(&id().parse::<i64>().unwrap()));
        }
    }
}
