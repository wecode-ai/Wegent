// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project completion into one durable cleanup intent per executor.
use crate::issue_write_schema::{LoopNodeSchema, json_literal};
use brz_mysql::{MysqlResult, MysqlRow, MysqlTransaction, MysqlTransactionService as Tx};
use std::collections::{BTreeMap, BTreeSet};
use wegent_backend_persistence::sql_support::quote_sql_literal as q;
use wegent_device_identity::resolve_runtime_route_identity_on as resolve;
use wegent_project_coordination::{
    loop_tasks::{loop_columns::CLOUD_CONTEXT_COLUMNS, loop_repository::EXECUTION_COLUMNS},
    project_store,
};

async fn target(tx: &mut Tx, owner: i64, device: &str) -> MysqlResult<String> {
    Ok(resolve(&mut &mut *tx, owner, device)
        .await?
        .and_then(|i| i.app_device_id)
        .unwrap_or_else(|| device.into()))
}

#[derive(Default)]
struct Group {
    owner: i64,
    device: String,
    tasks: BTreeSet<String>,
    target: String,
}

pub(super) type Pending = Vec<BTreeMap<&'static str, String>>;

/// Stage new intents until the caller's next flush. Board operations flush
/// them together with the incoming event after refreshing the task.
pub(super) async fn prepare(
    tx: &mut Tx,
    schema: &LoopNodeSchema,
    item: &super::Item,
    completed_at: Option<chrono::NaiveDateTime>,
) -> MysqlResult<Pending> {
    let mut pending = Vec::new();
    let issue = &item.entity;
    let id = q(&issue.id);
    let existing:Vec<MysqlRow>=tx.fetch_all(format!("SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.loop_item_id = {id} AND loop_items.resource_type IN ('workspace_cleanup')"),()).await?;
    let mut intents = BTreeMap::new();
    let unset_due = schema.unset("due_at", "'1970-01-01 00:00:01'");
    let unset_completed = schema.unset("completed_at", "'1970-01-01 00:00:01'");
    for row in existing {
        let owner: i64 = row.get("loop_items_task_user_id")?.unwrap_or_default();
        let device: String = row.get("loop_items_device_id")?.unwrap_or_default();
        if completed_at.is_none() {
            let id: String = row.get_required("loop_items_id")?;
            tx.execute(format!("UPDATE loop_items SET status='cancelled', due_at={unset_due}, version={}, updated_at=now(), completed_at={unset_completed} WHERE loop_items.id = {}",issue.version+1,q(&id)),()).await?;
        }
        if owner == 0 || device.is_empty() {
            continue;
        }
        let runtime = resolve(&mut &mut *tx, owner, &device)
            .await?
            .map_or_else(|| device.clone(), |i| i.runtime_device_id);
        let app = target(tx, owner, &device).await?;
        let key: String = row.get_required("loop_items_id")?;
        let metadata: Option<brz_mysql::Json<serde_json::Value>> =
            row.get("loop_items_metadata")?;
        let mut metadata = metadata
            .map(|m| m.0)
            .filter(|v| v.is_object())
            .unwrap_or_else(|| serde_json::json!({}));
        let changed = device != runtime || metadata["execution_target_id"] != app;
        metadata["execution_target_id"] = serde_json::json!(app);
        intents.insert((owner, runtime), (key, changed, metadata));
    }
    let Some(completed_at) = completed_at else {
        for ((_, device), (key, changed, metadata)) in intents {
            if changed {
                tx.execute(format!("UPDATE loop_items SET device_id={}, metadata={}, updated_at=now() WHERE loop_items.id = {}",q(&device),json_literal(&metadata),q(&key)),()).await?;
            }
        }
        return Ok(Vec::new());
    };
    let bindings:Vec<MysqlRow>=tx.fetch_all(format!("SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.loop_item_id = {id} AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.task_user_id IS NOT NULL AND loop_items.device_id IS NOT NULL AND loop_items.task_id IS NOT NULL AND loop_items.resource_type IN ('execution')"),()).await?;
    let columns = { EXECUTION_COLUMNS.to_owned() };
    let executions:Vec<MysqlRow>=tx.fetch_all(format!("SELECT {columns} FROM loop_item_executions WHERE loop_item_executions.loop_item_id = {id} AND loop_item_executions.executor_owner_user_id IS NOT NULL AND loop_item_executions.runtime_device_id != '' AND loop_item_executions.runtime_task_id != '' ORDER BY loop_item_executions.id DESC"),()).await?;
    let mut targets = BTreeMap::new();
    for row in executions {
        let owner: i64 = row.get_required("loop_item_executions_executor_owner_user_id")?;
        if owner == 0 {
            continue;
        }
        let device: String = row.get_required("loop_item_executions_runtime_device_id")?;
        let task: String = row.get_required("loop_item_executions_runtime_task_id")?;
        let submitted: Option<String> = row.get("loop_item_executions_execution_device_id")?;
        let app = target(
            tx,
            owner,
            submitted
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(&device),
        )
        .await?;
        targets.entry((owner, device, task)).or_insert(app);
    }
    let mut groups = Vec::<Group>::new();
    let mut positions = BTreeMap::new();
    for row in bindings {
        let owner: i64 = row.get_required("loop_items_task_user_id")?;
        let device: String = row.get_required("loop_items_device_id")?;
        let task: String = row.get_required("loop_items_task_id")?;
        if device.is_empty() || task.is_empty() {
            continue;
        }
        let runtime = resolve(&mut &mut *tx, owner, &device)
            .await?
            .map_or_else(|| device.clone(), |i| i.runtime_device_id);
        let index = *positions
            .entry((owner, runtime.clone()))
            .or_insert_with(|| {
                groups.push(Group {
                    owner,
                    device: runtime,
                    ..Default::default()
                });
                groups.len() - 1
            });
        let group = &mut groups[index];
        group.target = match targets.get(&(owner, device.clone(), task.clone())) {
            Some(v) => v.clone(),
            None => target(tx, owner, &device).await?,
        };
        group.tasks.insert(task);
    }
    let days = std::env::var("WORKTREE_CLEANUP_RETENTION_DAYS")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(7);
    let due = completed_at
        .checked_add_days(chrono::Days::new(days.into()))
        .ok_or_else(|| brz_mysql::MysqlError::InvalidQuery {
            reason: "cleanup retention exceeds date range".into(),
        })?;
    let due = q(&due.format("%Y-%m-%d %H:%M:%S%.6f").to_string());
    let version = issue.version + 1;
    for Group {
        owner,
        device,
        tasks,
        target,
    } in groups
    {
        let metadata = json_literal(
            &serde_json::json!({"runtime_task_ids":tasks,"execution_target_id":target}),
        );
        if let Some((key, _, _)) = intents.remove(&(owner, device.clone())) {
            let unset = schema.unset("completed_at", "'1970-01-01 00:00:01'");
            tx.execute(format!("UPDATE loop_items SET status='pending', due_at={due}, device_id={}, metadata={metadata}, version={version}, updated_at=now(), completed_at={unset} WHERE loop_items.id = {}",q(&device),q(&key)),()).await?;
        } else {
            let key = project_store::id();
            pending.push(BTreeMap::from([
                ("id", q(&key)),
                ("resource_type", q("workspace_cleanup")),
                ("cloud_project_id", q(&issue.cloud_project_id)),
                ("loop_item_id", id.clone()),
                ("task_user_id", owner.to_string()),
                ("device_id", q(&device)),
                (
                    "created_by_user_id",
                    issue.created_by_user_id.unwrap_or_default().to_string(),
                ),
                ("status", q("pending")),
                ("due_at", due.clone()),
                ("version", version.to_string()),
                ("metadata", metadata),
            ]));
        }
    }
    // Unbound intents retain their state, but follow the current device route.
    for ((_, device), (key, changed, metadata)) in intents {
        if changed {
            tx.execute(format!("UPDATE loop_items SET device_id={}, metadata={}, updated_at=now() WHERE loop_items.id = {}",q(&device),json_literal(&metadata),q(&key)),()).await?;
        }
    }
    Ok(pending)
}
