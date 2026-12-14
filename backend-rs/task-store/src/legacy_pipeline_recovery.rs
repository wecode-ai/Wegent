// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Locked inspection of durable Python pipeline handoffs.
//!
//! The task label owns the intent. The active PipelineRecovery Kind links the
//! queue member to the task's owner. Inspection does not change either row.

use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};
use serde::Deserialize;
use serde_json::Value;

use crate::projection::task_column;
use crate::task_store::task_for_update_first_statement;
use crate::task_store_edit::MessageEditTables;
use crate::task_store_pipeline::dispatchable_task_status;
use crate::task_store_statements::{subtask_by_id_statement, subtask_column_index};

const NATIVE_HANDOFF: &str = "/metadata/labels/pipelinePendingHandoff";

/// The task and completed assistant identified by a legacy queue member.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HandoffKey {
    task_id: i64,
    completed_subtask_id: i64,
}

impl HandoffKey {
    pub fn from_member(member: &str) -> Option<Self> {
        let (task, completed) = member.split_once(':')?;
        let task_id = task.parse::<i64>().ok()?;
        let completed_subtask_id = completed.parse::<i64>().ok()?;
        let key = Self {
            task_id,
            completed_subtask_id,
        };
        (task_id > 0 && completed_subtask_id > 0 && key.member() == member).then_some(key)
    }

    pub fn task_id(self) -> i64 {
        self.task_id
    }

    pub fn completed_subtask_id(self) -> i64 {
        self.completed_subtask_id
    }

    fn member(self) -> String {
        format!("{}:{}", self.task_id, self.completed_subtask_id)
    }

    fn label(self) -> String {
        format!("pipelineAutoAdvance:{}", self.completed_subtask_id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommittedPair {
    pub user_subtask_id: i64,
    pub assistant_subtask_id: i64,
}

/// A verified state snapshot while the caller still holds the transaction.
#[derive(Debug, PartialEq)]
pub struct LegacyIntent {
    pub key: HandoffKey,
    pub owner_user_id: i64,
    pub next_stage_index: u64,
    pub advance_info: Value,
    pub next_pair: Option<CommittedPair>,
    pub dispatch_acknowledged: bool,
}

#[derive(Debug)]
pub enum Verification {
    Ready(LegacyIntent),
    /// The active task or its legacy label was not found.
    Missing,
    /// The task, stage, or latest assistant no longer matches the saved intent.
    Changed,
    /// No active inventory row links the handoff to the locked task's owner.
    NoOwnedInventory,
    /// An existing Rust handoff owns or conflicts with this task.
    NativePending,
    /// A stored identifier, document, or pair could not be validated.
    Invalid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Acceptance {
    ExecutorManager,
    Stream,
}

/// Claim an already prepared pair after locking and rechecking its exact intent.
pub async fn claim_prepared_on(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    expected: &LegacyIntent,
) -> MysqlResult<bool> {
    let Some(pair) = expected.next_pair else {
        return Ok(false);
    };
    if !still_prepared(tx, tables, expected).await? {
        return Ok(false);
    }
    let now = chrono::Local::now().naive_local();
    let changed = tx.execute(
        format!("UPDATE {} SET status = 'RUNNING', updated_at = ? WHERE id = ? AND task_id = ? AND role = 'ASSISTANT' AND status = 'PENDING'", tables.subtasks),
        (now, pair.assistant_subtask_id, expected.key.task_id()),
    ).await?;
    if changed.rows_affected != 0 {
        tx.execute(
            format!("UPDATE {} SET json = JSON_SET(json, '$.status.status', 'RUNNING'), updated_at = ? WHERE id = ?", tables.tasks),
            (now, expected.key.task_id()),
        ).await?;
    }
    Ok(true)
}

/// The manager owns its queued execution. Stream acceptance keeps the intent
/// available until the child reaches a terminal state.
pub async fn acknowledge_prepared_on(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    expected: &LegacyIntent,
    acceptance: Acceptance,
) -> MysqlResult<bool> {
    let Some(pair) = expected.next_pair else {
        return Ok(false);
    };
    if !still_prepared(tx, tables, expected).await? {
        return Ok(false);
    }
    let path = format!("$.metadata.labels.\"{}\"", expected.key.label());
    let now = chrono::Local::now().naive_local();
    match acceptance {
        Acceptance::ExecutorManager => {
            tx.execute(
                format!(
                    "UPDATE {} SET json = JSON_REMOVE(json, ?), updated_at = ? WHERE id = ?",
                    tables.tasks
                ),
                (path, now, expected.key.task_id()),
            )
            .await?;
        }
        Acceptance::Stream if !expected.dispatch_acknowledged => {
            let label = serde_json::json!({
                "advance_info": expected.advance_info,
                "next_pair": [pair.user_subtask_id, pair.assistant_subtask_id],
                "dispatch_acknowledged": true,
            })
            .to_string();
            tx.execute(
                format!(
                    "UPDATE {} SET json = JSON_SET(json, ?, ?), updated_at = ? WHERE id = ?",
                    tables.tasks
                ),
                (path, label, now, expected.key.task_id()),
            )
            .await?;
        }
        Acceptance::Stream => {}
    }
    Ok(true)
}

/// Retire an owned inventory row only after verifying its durable label is gone.
pub async fn retire_missing_on(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    key: HandoffKey,
) -> MysqlResult<bool> {
    let task: Option<MysqlRow> = tx
        .fetch_optional(
            task_for_update_first_statement(&tables.tasks),
            (key.task_id(),),
        )
        .await?;
    let Some(task) = task else { return Ok(false) };
    let (Some(owner), Some(Json(document))) = (
        task_column::<i64>(&task, "user_id"),
        task_column::<Json<Value>>(&task, "json"),
    ) else {
        return Ok(false);
    };
    let Some(labels) = document.pointer("/metadata/labels") else {
        return remove_inventory(tx, key, owner).await;
    };
    if let Some(labels) = labels.as_object()
        && labels.get(&key.label()).is_none_or(Value::is_null)
    {
        return remove_inventory(tx, key, owner).await;
    }
    Ok(false)
}

async fn remove_inventory(
    tx: &mut impl MysqlTransaction,
    key: HandoffKey,
    owner: i64,
) -> MysqlResult<bool> {
    tx.execute(
        "DELETE FROM kinds WHERE user_id = ? AND kind = 'PipelineRecovery' AND namespace = 'internal' AND name = ?",
        (owner, key.member()),
    ).await?;
    Ok(true)
}

async fn still_prepared(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    expected: &LegacyIntent,
) -> MysqlResult<bool> {
    Ok(matches!(
        verify_on(tx, tables, expected.key).await?,
        Verification::Ready(current) if &current == expected
    ))
}

#[derive(Deserialize)]
struct StoredIntent {
    advance_info: Value,
    // A null pair is valid. The original writer always emits the key.
    next_pair: Value,
    #[serde(default)]
    dispatch_acknowledged: bool,
}

impl StoredIntent {
    fn decode(self, key: HandoffKey, owner_user_id: i64) -> Option<LegacyIntent> {
        let next_stage_index = self.advance_info.get("next_stage_index")?.as_u64()?;
        next_stage_index.checked_sub(1)?;
        let next_pair = serde_json::from_value::<Option<[i64; 2]>>(self.next_pair).ok()?;
        let next_pair = match next_pair {
            Some([user_subtask_id, assistant_subtask_id]) => {
                if user_subtask_id <= 0
                    || assistant_subtask_id <= 0
                    || user_subtask_id == assistant_subtask_id
                    || [user_subtask_id, assistant_subtask_id].contains(&key.completed_subtask_id)
                {
                    return None;
                }
                Some(CommittedPair {
                    user_subtask_id,
                    assistant_subtask_id,
                })
            }
            None => None,
        };
        Some(LegacyIntent {
            key,
            owner_user_id,
            next_stage_index,
            advance_info: self.advance_info,
            next_pair,
            dispatch_acknowledged: self.dispatch_acknowledged,
        })
    }
}

#[derive(FromMysqlRow)]
struct Assistant {
    id: i64,
    status: String,
}

/// Verify the stored handoff in a writer transaction on the resolved task shard.
///
/// Resolve `tables` through the owning task store for `key.task_id()` before
/// entering the transaction. The task, inventory and subtask locks belong to
/// that transaction. A dispatcher must separately obtain the watchdog and verify
/// the Redis reservation, execution lease, and remaining dispatch prerequisites.
pub async fn verify_on(
    tx: &mut impl MysqlTransaction,
    tables: &MessageEditTables,
    key: HandoffKey,
) -> MysqlResult<Verification> {
    let task: Option<MysqlRow> = tx
        .fetch_optional(
            task_for_update_first_statement(&tables.tasks),
            (key.task_id,),
        )
        .await?;
    let Some(task) = task else {
        return Ok(Verification::Missing);
    };
    let (Some(active), Some(owner), Some(Json(document))) = (
        task_column::<i64>(&task, "is_active"),
        task_column::<i64>(&task, "user_id"),
        task_column::<Json<Value>>(&task, "json"),
    ) else {
        return Ok(Verification::Invalid);
    };
    if active != 1 {
        return Ok(Verification::Missing);
    }
    if !document.is_object()
        || document
            .get("metadata")
            .is_some_and(|value| !value.is_object())
    {
        return Ok(Verification::Invalid);
    }
    let labels = match document.pointer("/metadata/labels") {
        Some(Value::Object(labels)) => labels,
        None | Some(Value::Null) => return Ok(Verification::Missing),
        Some(_) => return Ok(Verification::Invalid),
    };
    let Some(label) = labels.get(&key.label()).filter(|value| !value.is_null()) else {
        return Ok(Verification::Missing);
    };
    if document
        .pointer(NATIVE_HANDOFF)
        .is_some_and(|value| !value.is_null())
    {
        return Ok(Verification::NativePending);
    }
    let Some(intent) = label
        .as_str()
        .and_then(|text| serde_json::from_str::<StoredIntent>(text).ok())
        .and_then(|stored| stored.decode(key, owner))
    else {
        return Ok(Verification::Invalid);
    };
    match matches_stage(&document, &intent) {
        Some(true) => {}
        Some(false) => return Ok(Verification::Changed),
        None => return Ok(Verification::Invalid),
    }
    let inventory: Option<i64> = tx
        .fetch_optional(
            "SELECT id FROM kinds WHERE user_id = ? AND kind = 'PipelineRecovery' \
             AND namespace = 'internal' AND name = ? AND is_active IS true LIMIT 1 FOR UPDATE",
            (owner, key.member()),
        )
        .await?;
    if inventory.is_none() {
        return Ok(Verification::NoOwnedInventory);
    }
    verify_subtasks(tx, &tables.subtasks, intent).await
}

fn matches_stage(document: &Value, intent: &LegacyIntent) -> Option<bool> {
    let expected = if intent.next_pair.is_some() {
        intent.next_stage_index
    } else {
        intent.next_stage_index - 1
    };
    let spec = document.get("spec")?.as_object()?;
    let current = match spec
        .get("currentStage")
        .filter(|value| crate::json_compat::python_truthy(value))
    {
        None => 0,
        Some(value) => value.as_u64()?,
    };
    if document
        .get("status")
        .is_some_and(|value| crate::json_compat::python_truthy(value) && !value.is_object())
    {
        return None;
    }
    Some(dispatchable_task_status(document).is_some() && current == expected)
}

async fn verify_subtasks(
    tx: &mut impl MysqlTransaction,
    table: &str,
    intent: LegacyIntent,
) -> MysqlResult<Verification> {
    let latest: Option<Assistant> = tx
        .fetch_optional(
            format!(
                "SELECT id, status FROM {table} WHERE task_id = ? AND `role` = 'ASSISTANT' \
                 AND status IN ('PENDING','RUNNING','COMPLETED','FAILED','CANCELLED','PENDING_CONFIRMATION') \
                 ORDER BY message_id DESC, id DESC LIMIT 1 FOR UPDATE"
            ),
            (intent.key.task_id,),
        )
        .await?;
    let Some(latest) = latest else {
        return Ok(Verification::Changed);
    };
    match intent.next_pair {
        None if latest.id == intent.key.completed_subtask_id && latest.status == "COMPLETED" => {}
        Some(pair)
            if latest.id == pair.assistant_subtask_id
                && matches!(latest.status.as_str(), "PENDING" | "RUNNING") =>
        {
            let user: Option<MysqlRow> = tx
                .fetch_optional(
                    format!("{} FOR UPDATE", subtask_by_id_statement(table)),
                    (pair.user_subtask_id,),
                )
                .await?;
            if !user.is_some_and(|row| is_user_message(&row, intent.key.task_id)) {
                return Ok(Verification::Invalid);
            }
        }
        _ => return Ok(Verification::Changed),
    }
    Ok(Verification::Ready(intent))
}

fn is_user_message(row: &MysqlRow, task_id: i64) -> bool {
    let actual_task =
        subtask_column_index("task_id").and_then(|index| row.get_at::<i64>(index).ok());
    let role = subtask_column_index("role").and_then(|index| row.get_at::<String>(index).ok());
    actual_task == Some(task_id) && role.as_deref() == Some("USER")
}

#[cfg(test)]
#[path = "legacy_pipeline_recovery_tests.rs"]
mod tests;
