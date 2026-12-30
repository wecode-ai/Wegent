// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Transactional persistence for Issue links on a runtime session.
//!
//! Mirrors `LoopItemService._bind_task` (`app/services/loop_items/service.py`)
//! and `require_conversation_reservation`
//! (`app/services/loop_items/stand_in_conversations.py`). The caller supplies
//! the already-authorized Issue row and the request metadata; this module owns
//! the row lock, the caller's owned-device identity expansion, the active
//! binding refresh or insert, the collaborator row, and the post-write read.

use super::loop_columns::CLOUD_CONTEXT_COLUMNS;
use super::loop_repository::{BindingRow, TaskItemFullRow};
use crate::{
    cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN},
    loop_node_storage::{LoopNodeSchema, json_literal},
    project_store,
};
use brz_mysql::{Json, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::Value;
use std::collections::BTreeMap;
use wegent_backend_persistence::sql_support::quote_sql_literal as q;
use wegent_device_identity::{
    DeviceKindRow, kinds_device_query, resolve_owned_device_alias_on,
    unambiguous_device_identity_ids,
};

/// The bind failures the caller maps to the source FastAPI responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskBindingRejection {
    /// `404 "TODO not found"` (the locked row disappeared).
    TodoNotFound,
    /// `404 "TODO not found"` (a stand-in conversation on a projectless Issue).
    StandInRequiresProject,
    /// `403 "Stand-in conversations require an active owned device"`.
    ActiveDeviceRequired,
    /// `409 "This stand-in Issue conversation is already reserved"`.
    ConversationReserved,
}

/// The request values `_bind_task` reads (`LoopItemTaskBind`).
pub struct TaskBindingInput<'a> {
    pub device_id: &'a str,
    pub task_id: &'a str,
    pub task_title: Option<&'a str>,
    pub backend_task_id: Option<i64>,
    pub stand_in_conversation_id: Option<&'a str>,
    /// `_task_binding_metadata(values)`; an empty object stores `NULL`.
    pub metadata: Value,
}

/// `owned_device_aliases`: the unambiguous owned-device addresses.
pub async fn owned_device_aliases_on<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i32,
    device_id: &str,
) -> MysqlResult<Vec<String>> {
    let devices: Vec<DeviceKindRow> = transaction
        .fetch_all(kinds_device_query(i64::from(user_id)), ())
        .await?;
    Ok(unambiguous_device_identity_ids(&devices, device_id))
}

const LIVE: &str = "(loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";
pub(super) const LINKED: &str = "(loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

// Execution rows previously used non-negative ranks. Keep those readable,
// but exclude retained links from all implicit task-context lookups.
pub(super) const SELECTED: &str = "loop_items.sort_order >= 0";

pub(super) fn project_access(user: i32) -> String {
    let readable = crate::cloud_projects::collaboration_access::readable_project_ids(user);
    format!(
        "(SELECT 1 FROM ({readable}) readable WHERE readable.project_id = loop_items.cloud_project_id LIMIT 1)=1"
    )
}

pub async fn reserve_on(
    tx: &mut impl MysqlTransaction,
    item: &TaskItemFullRow,
    user: i32,
    input: &TaskBindingInput<'_>,
) -> MysqlResult<Option<TaskBindingRejection>> {
    let Some(conversation) = input.stand_in_conversation_id else {
        return Ok(None);
    };
    if item.cloud_project_id.is_empty() {
        return Ok(Some(TaskBindingRejection::StandInRequiresProject));
    }
    if resolve_owned_device_alias_on(&mut &mut *tx, user.into(), input.device_id)
        .await?
        .is_none()
    {
        return Ok(Some(TaskBindingRejection::ActiveDeviceRequired));
    }
    let issue = q(&item.id);
    let _: MysqlRow = tx.fetch_one(format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {issue} AND loop_items.resource_type IN ('task') FOR UPDATE"
    ),()).await?;
    let conversation = q(conversation);
    let path = q(r#"$."stand_in_conversation_id""#);
    let reservations:Vec<BindingRow>=tx.fetch_all(format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.cloud_project_id = {} AND loop_items.loop_item_id = {issue} \
        AND loop_items.task_user_id = {user} AND {LIVE} AND {LINKED} AND (CASE JSON_EXTRACT(loop_items.metadata, {path}) WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, {path})) END = {conversation} OR loop_items.task_id = {conversation}) AND loop_items.resource_type IN ('execution') FOR UPDATE",q(&item.cloud_project_id)
    ),()).await?;
    for binding in reservations {
        if binding.task_id != input.task_id {
            return Ok(Some(TaskBindingRejection::ConversationReserved));
        }
        if binding.device_id.as_deref() == Some(input.device_id) {
            continue;
        }
        let aliases = owned_device_aliases_on(tx, user, input.device_id).await?;
        if binding
            .device_id
            .as_ref()
            .is_none_or(|id| !aliases.contains(id))
        {
            return Ok(Some(TaskBindingRejection::ConversationReserved));
        }
    }
    Ok(None)
}

const NEWEST: &str = "ORDER BY sort_order DESC, linked_at DESC, id DESC LIMIT 1";

fn selection_owner(ids: &str) -> String {
    format!(
        "resource_type='execution' AND task_user_id=? AND task_id=? AND device_id IN ({ids}) AND {LIVE} AND {LINKED}"
    )
}

/// Recheck an uncertain DELETE on the primary without repeating it.
pub async fn selection_after_unlink(
    mysql: &brz_mysql::MysqlService,
    user: i32,
    device: &str,
    task: &str,
    expected: Option<&str>,
) -> MysqlResult<Option<UnlinkReceipt>> {
    mysql
        .with_transaction(async |tx| {
            let aliases = owned_device_aliases_on(tx, user, device).await?;
            let owner = selection_owner(&binding_device_literals(aliases));
            let next = selection_on(tx, user, task, &owner, false).await?;
            // A different current selection does not prove that the old link was removed.
            if let Some(expected) = expected
                && next.as_ref().is_none_or(|row| row["id"] != expected)
            {
                let access = project_access(user);
                let retained: Option<String> = tx
                    .fetch_optional(
                        format!("SELECT id FROM loop_items WHERE {owner} AND id=? AND {access}"),
                        (user, task, expected),
                    )
                    .await?;
                if retained.is_some() {
                    return Ok(None);
                }
            }
            Ok(Some(UnlinkReceipt { next }))
        })
        .await
}

async fn selection_on(
    tx: &mut impl MysqlTransaction,
    user: i32,
    task: &str,
    owner: &str,
    lock: bool,
) -> MysqlResult<Option<Value>> {
    let access = project_access(user);
    let lock = if lock { " FOR UPDATE" } else { "" };
    let row: Option<MysqlRow> = tx.fetch_optional(format!(
            "SELECT id, cloud_project_id, loop_item_id FROM loop_items WHERE {owner} AND {SELECTED} AND {access} {NEWEST}{lock}"
        ), (user,task)).await?;
    row.map(|row| -> MysqlResult<Value> {
        Ok(serde_json::json!({
            "id": row.get_required::<String>("id")?,
            "cloud_project_id": row.get::<String>("cloud_project_id")?,
            "loop_item_id": row.get::<String>("loop_item_id")?.filter(|item| !item.is_empty()),
        }))
    })
    .transpose()
}

/// The next selection is read under the same writer lock as the deletion.
pub struct UnlinkReceipt {
    pub next: Option<Value>,
}

/// Removing the selected Issue clears context. Other links stay attached.
pub async fn unlink_on(
    tx: &mut impl MysqlTransaction,
    user: i32,
    device: &str,
    task: &str,
    item: Option<&str>,
    binding: Option<&str>,
    return_selection: bool,
) -> MysqlResult<Option<UnlinkReceipt>> {
    let aliases = owned_device_aliases_on(tx, user, device).await?;
    if aliases.is_empty() {
        return Ok(binding.is_none().then_some(UnlinkReceipt { next: None }));
    }
    let ids = binding_device_literals(aliases);
    let owner = selection_owner(&ids);
    let current = selection_on(tx, user, task, &owner, true).await?;
    let selected_id = current.as_ref().and_then(|row| row["id"].as_str());
    let removing_current = item.is_none_or(|item| {
        current
            .as_ref()
            .is_some_and(|row| row["loop_item_id"] == item)
    });
    if let Some(id) = selected_id.filter(|_| removing_current) {
        if binding.is_some_and(|expected| id != expected) {
            return Ok(None);
        }
        // Older clients left several ranked links. Clear their selection in
        // the same write, without unlinking any of the other Issues.
        tx.execute(
            format!(
            "UPDATE loop_items SET sort_order=-1, unlinked_at=IF(id=?,UTC_TIMESTAMP(6),unlinked_at),
             updated_at=NOW() WHERE {owner} AND {SELECTED}"
        ),
            (id, user, task),
        )
        .await?;
        return Ok(Some(UnlinkReceipt { next: None }));
    }
    let Some(item) = item else {
        return Ok(binding.is_none().then_some(UnlinkReceipt { next: None }));
    };
    let mut scope = format!(" AND loop_item_id={}", q(item));
    if let Some(id) = binding {
        scope.push_str(&format!(" AND id={}", q(id)));
    }
    if let Some(id) = selected_id {
        scope.push_str(&format!(" AND id!={}", q(id)));
    }
    let updated = tx.execute(format!(
        "UPDATE loop_items SET unlinked_at=UTC_TIMESTAMP(6),updated_at=NOW() WHERE {owner}{scope} {NEWEST}"
    ), (user,task)).await?;
    if binding.is_some() && updated.rows_affected != 1 {
        return Ok(None);
    }
    let next = if return_selection { current } else { None };
    Ok(Some(UnlinkReceipt { next }))
}

fn merge_metadata(mut stored: Value, changes: &serde_json::Map<String, Value>) -> Option<Value> {
    if changes.is_empty() || changes.iter().all(|(k, v)| stored.get(k) == Some(v)) {
        return None;
    }
    if !stored.is_object() {
        stored = serde_json::json!({});
    }
    for (key, value) in changes {
        stored[key] = value.clone();
    }
    Some(stored)
}

/// Compute the row-level update without executing it, so the schema
/// reflection can precede the first write of the transaction.
struct CurrentUpdate {
    id: String,
    sql: Option<String>,
}

fn current_update(row: &MysqlRow, input: &TaskBindingInput<'_>) -> MysqlResult<CurrentUpdate> {
    let id: String = row.get_required("loop_items_id")?;
    let mut updates = Vec::new();
    if let Some(title) = input.task_title.filter(|s| !s.is_empty())
        && row.get::<String>("loop_items_task_title")?.as_deref() != Some(title)
    {
        updates.push(format!("task_title={}", q(title)));
    }
    if let Some(new) = input.metadata.as_object().filter(|o| !o.is_empty()) {
        let data: Value = row
            .get::<Json<Value>>("loop_items_metadata")?
            .map(|v| v.0)
            .unwrap_or_default();
        if let Some(merged) = merge_metadata(data, new) {
            updates.push(format!("metadata={}", json_literal(&merged)));
        }
    }
    let sql = (!updates.is_empty()).then(|| {
        format!(
            "UPDATE loop_items SET {}, updated_at=now() WHERE loop_items.id = {}",
            updates.join(", "),
            q(&id)
        )
    });
    Ok(CurrentUpdate { id, sql })
}

// Python passes owned_device_aliases directly to SQLAlchemy IN.
fn binding_device_literals(aliases: Vec<String>) -> String {
    wegent_python_compat::py_str_set_order::PyStrSetOrder::from_values(aliases)
        .order()
        .iter()
        .map(|id| q(id))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Caller holds the Issue lock and has checked access and the active executor account.
pub async fn bind_on(
    tx: &mut impl MysqlTransaction,
    item: &TaskItemFullRow,
    user: i32,
    input: &TaskBindingInput<'_>,
) -> MysqlResult<String> {
    bind_unconditionally(tx, &item.cloud_project_id, &item.id, user, input).await
}

pub async fn bind_project_on(
    tx: &mut impl MysqlTransaction,
    project: &str,
    user: i32,
    input: &TaskBindingInput<'_>,
) -> MysqlResult<String> {
    bind_unconditionally(tx, project, "", user, input).await
}

async fn bind_unconditionally(
    tx: &mut impl MysqlTransaction,
    project: &str,
    item_id: &str,
    user: i32,
    input: &TaskBindingInput<'_>,
) -> MysqlResult<String> {
    Ok(bind_context_on(tx, project, item_id, user, input, None)
        .await?
        .expect("unconditional binding cannot conflict"))
}

/// Check the observed binding inside the write transaction. An empty ID requires
/// an unbound task. None preserves unconditional interactive binding.
pub async fn bind_context_on(
    tx: &mut impl MysqlTransaction,
    project: &str,
    item_id: &str,
    user: i32,
    input: &TaskBindingInput<'_>,
    expected_binding_id: Option<&str>,
) -> MysqlResult<Option<String>> {
    let aliases = owned_device_aliases_on(tx, user, input.device_id).await?;
    let ids = binding_device_literals(aliases);
    let scope = format!(
        "loop_items.task_id = {} AND {LINKED} AND {LIVE} AND loop_items.task_user_id = {user} AND loop_items.device_id IN ({ids}) AND loop_items.resource_type IN ('execution')",
        q(input.task_id)
    );
    let select = |extra: &str, filter: &str| {
        format!(
            "SELECT {CLOUD_CONTEXT_COLUMNS}{extra} FROM loop_items WHERE {scope}{filter} {NEWEST} FOR UPDATE"
        )
    };
    // Read the newest link, including retained rows, so a first bind needs
    // no additional probes. Legacy rows use non-negative selection ranks.
    let access =
        (expected_binding_id.is_some() && !project.is_empty()).then(|| project_access(user));
    let query = match &access {
        Some(predicate) => select(&format!(", IF({predicate},1,0) AS readable"), ""),
        None => select("", ""),
    };
    let newest: Option<MysqlRow> = tx.fetch_optional(query, ()).await?;
    let has_links = newest.is_some();
    let has_selection = newest
        .as_ref()
        .map(|row| row.get_required::<i32>("loop_items_sort_order"))
        .transpose()?
        .is_some_and(|rank| rank >= 0);
    let active = match (&newest, access) {
        _ if !has_selection => None,
        (Some(row), Some(predicate)) if row.get_required::<i64>("readable")? == 0 => {
            tx.fetch_optional(select("", &format!(" AND {SELECTED} AND {predicate}")), ())
                .await?
        }
        _ => newest,
    };
    let current_id = active
        .as_ref()
        .map(|row| row.get_required::<String>("loop_items_id"))
        .transpose()?;
    if expected_binding_id
        .is_some_and(|expected| current_id.as_deref().unwrap_or_default() != expected)
    {
        return Ok(None);
    }
    let active_item = active
        .as_ref()
        .map(|row| row.get::<String>("loop_items_loop_item_id"))
        .transpose()?
        .flatten();
    let same = active
        .as_ref()
        .map(|row| -> MysqlResult<bool> {
            Ok(active_item.as_deref().unwrap_or_default() == item_id
                && (!item_id.is_empty()
                    || row.get::<String>("loop_items_cloud_project_id")?.as_deref()
                        == Some(project)))
        })
        .transpose()?
        .unwrap_or(false);
    let additive = !item_id.is_empty()
        && !project.is_empty()
        && input.stand_in_conversation_id.is_none()
        && [
            "workflow_node_id",
            "dispatch_id",
            "human_assignment_id",
            "assignment_id",
        ]
        .iter()
        .all(|key| input.metadata[*key].is_null());
    let existing: Option<MysqlRow> = if same {
        active
    } else {
        if let Some(id) = &current_id
            && (!additive || active_item.as_deref().is_none_or(str::is_empty))
        {
            tx.execute(format!("UPDATE loop_items SET unlinked_at=UTC_TIMESTAMP(6),updated_at=NOW() WHERE resource_type='execution' AND id={}",q(id)),()).await?;
        }
        // The owned task has at most one selected link, even when a
        // previously selected project is no longer readable.
        if has_selection {
            tx.execute(
                format!("UPDATE loop_items SET sort_order=-1 WHERE {scope} AND {SELECTED}"),
                (),
            )
            .await?;
        }
        if additive && has_links {
            tx.fetch_optional(
                select(
                    "",
                    &format!(
                        " AND loop_items.loop_item_id={} AND loop_items.cloud_project_id={}",
                        q(item_id),
                        q(project)
                    ),
                ),
                (),
            )
            .await?
        } else {
            None
        }
    };
    let existing = existing.as_ref();
    if !same && let Some(row) = existing {
        let id: String = row.get_required("loop_items_id")?;
        tx.execute(
            format!(
                "UPDATE loop_items SET sort_order=0,linked_at=UTC_TIMESTAMP(6),updated_at=NOW() WHERE id={}",
                q(&id)
            ),
            (),
        )
        .await?;
    }
    let linked = if existing.is_none() {
        Some(chrono::Utc::now())
    } else {
        None
    };
    let add_member = if item_id.is_empty() || project.is_empty() {
        false
    } else {
        // The actor is the collaborator. Project EXECUTE already requires Viewer or higher.
        let _: MysqlRow = tx.fetch_one(format!("SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND loop_items.resource_type IN ('project')",q(project)),()).await?;
        let member:Option<MysqlRow>=tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.loop_item_id = {} AND loop_items.user_id = {user} AND loop_items.resource_type IN ('collaborator') LIMIT 1",q(item_id)),()).await?;
        member.is_none()
    };
    // Source stages the binding mutation until flush. Resolve the project
    // and collaborator first, including for an already linked task.
    let current = existing.map(|row| current_update(row, input)).transpose()?;
    // Assigning a fresh metadata dict marks the ORM row dirty even when
    // equal values suppress the UPDATE. Schema inspection still runs at flush.
    let assigned_metadata = input.metadata.as_object().is_some_and(|m| !m.is_empty());
    if let Some(current) = &current
        && !assigned_metadata
        && current.sql.is_none()
        && !add_member
    {
        return Ok(Some(current.id.clone()));
    }
    // SQLAlchemy reflects the LoopNode schema before adapting the first write.
    let schema = LoopNodeSchema::load(tx).await?;
    let id = if let Some(current) = current {
        if let Some(sql) = current.sql {
            tx.execute(sql, ()).await?;
        }
        current.id
    } else {
        let id = project_store::id();
        let mut fields = BTreeMap::from([
            ("id", q(&id)),
            ("resource_type", "'execution'".into()),
            ("task_user_id", user.to_string()),
            ("linked_by_user_id", user.to_string()),
            ("task_id", q(input.task_id)),
            ("device_id", q(input.device_id)),
            (
                "linked_at",
                q(&linked
                    .expect("new binding has a timestamp")
                    .format("%Y-%m-%d %H:%M:%S%.6f")
                    .to_string()),
            ),
        ]);
        if !item_id.is_empty() {
            fields.insert("loop_item_id", q(item_id));
        }
        if !project.is_empty() {
            fields.insert("cloud_project_id", q(project));
        }
        if let Some(title) = input.task_title {
            fields.insert("task_title", q(title));
        }
        if let Some(task) = input.backend_task_id {
            fields.insert("backend_task_id", task.to_string());
        }
        if input.metadata.as_object().is_some_and(|v| !v.is_empty()) {
            fields.insert("metadata", json_literal(&input.metadata));
        }
        schema.insert(tx, fields).await?;
        id
    };
    if add_member {
        let key = project_store::id();
        schema
            .insert(
                tx,
                BTreeMap::from([
                    ("id", q(&key)),
                    ("resource_type", "'collaborator'".into()),
                    ("loop_item_id", q(item_id)),
                    ("user_id", user.to_string()),
                    ("added_by_user_id", user.to_string()),
                    ("source", "'task'".into()),
                ]),
            )
            .await?;
    }
    Ok(Some(id))
}

/// Read the stored timestamp and merged metadata before releasing the write transaction.
pub async fn refresh(
    mut mysql: impl brz_mysql::MysqlExecutor,
    id: &str,
) -> MysqlResult<BindingRow> {
    let row: MysqlRow = mysql
        .fetch_one(
            "SELECT id, cloud_project_id, loop_item_id, task_user_id, device_id, task_id, \
         task_title, backend_task_id, linked_by_user_id, linked_at, unlinked_at, metadata \
         FROM loop_items WHERE id = ? AND resource_type = 'execution' FOR UPDATE",
            (id,),
        )
        .await?;
    Ok(BindingRow {
        id: row.get_required("id")?,
        cloud_project_id: row.get("cloud_project_id")?,
        loop_item_id: row.get("loop_item_id")?,
        task_user_id: row.get_required("task_user_id")?,
        device_id: row.get("device_id")?,
        task_id: row.get_required("task_id")?,
        task_title: row.get("task_title")?,
        backend_task_id: row.get("backend_task_id")?,
        linked_by_user_id: row.get_required("linked_by_user_id")?,
        linked_at: row.get("linked_at")?,
        unlinked_at: row.get("unlinked_at")?,
        metadata: row.get("metadata")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn recovery_checks_device_and_selection_on_the_writer() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let empty = |_: &str| (vec![("id", Cell::I32(0))], vec![]);
        let writer = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.contains("FROM kinds") {
                return (vec![("id", Cell::I32(0))], vec![]);
            }
            let row = vec![
                ("id", Cell::Text("selection".into())),
                ("cloud_project_id", Cell::Text("43".into())),
                ("loop_item_id", Cell::Text("DEV-10".into())),
            ];
            (row.clone(), vec![row])
        })
        .await;
        let replica = MysqlRows::start_results(empty).await;
        let mysql = brz_mysql::MysqlService::connect_lazy_read_write_with_options(
            &writer.url,
            &replica.url,
            Default::default(),
        )
        .unwrap();
        assert_eq!(
            selection_after_unlink(&mysql, 19, "device", "task", None)
                .await
                .unwrap()
                .unwrap()
                .next
                .unwrap()["loop_item_id"],
            "DEV-10"
        );
        assert!(replica.queries().is_empty());
        let queries = writer.requests();
        assert_eq!(
            queries
                .iter()
                .filter(|q| q.sql.starts_with("SELECT"))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn binding_readback_uses_writer_even_when_replica_is_empty() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let writer = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("INSERT") {
                return (vec![], vec![]);
            }
            let row = vec![
                ("id", Cell::Text("42".into())),
                ("cloud_project_id", Cell::Null),
                ("loop_item_id", Cell::Text("item".into())),
                ("task_user_id", Cell::I32(9)),
                ("device_id", Cell::Null),
                ("task_id", Cell::Text("task".into())),
                ("task_title", Cell::Null),
                ("backend_task_id", Cell::Null),
                ("linked_by_user_id", Cell::I32(9)),
                ("linked_at", Cell::DateTime),
                ("unlinked_at", Cell::Null),
                ("metadata", Cell::Text(r#"{"existing":true}"#.into())),
            ];
            (row.clone(), vec![row])
        })
        .await;
        let replica =
            MysqlRows::start_results(|_| (vec![("id", Cell::Text(String::new()))], vec![])).await;
        let mysql = brz_mysql::MysqlService::connect_lazy_read_write_with_options(
            &writer.url,
            &replica.url,
            Default::default(),
        )
        .unwrap();
        let saved = mysql
            .with_transaction(async |tx| {
                tx.execute(
                    "INSERT INTO loop_items (id, resource_type) VALUES ('42','execution')",
                    (),
                )
                .await?;
                refresh(tx, "42").await
            })
            .await
            .unwrap();
        assert_eq!(saved.id, "42");
        assert!(saved.linked_at.is_some());
        assert!(replica.queries().is_empty());
        let sql: Vec<_> = writer.requests().into_iter().map(|q| q.sql).collect();
        let read = sql
            .iter()
            .position(|q| q.contains("FROM loop_items"))
            .unwrap();
        assert!(sql[read - 1].starts_with("INSERT"));
        assert_eq!(sql[read + 1], "COMMIT");
        // The same query through the pool must still use the lagging replica.
        assert!(refresh(&mysql, "42").await.is_err());
        assert_eq!(replica.queries().len(), 1);
    }

    #[tokio::test]
    async fn stale_link_confirmation_cannot_replace_a_concurrent_binding() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let writer = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.contains("FROM kinds") {
                return (vec![("id", Cell::I32(0))], vec![]);
            }
            let row = vec![
                ("loop_items_id", Cell::Text("concurrent".into())),
                ("loop_items_sort_order", Cell::I32(2)),
                ("readable", Cell::I32(1)),
            ];
            (row.clone(), vec![row])
        })
        .await;
        let mysql = brz_mysql::MysqlService::connect_lazy_read_write_with_options(
            &writer.url,
            &writer.url,
            Default::default(),
        )
        .unwrap();
        let result = mysql
            .with_transaction(async |tx| {
                let input = TaskBindingInput {
                    device_id: "device",
                    task_id: "task",
                    task_title: None,
                    backend_task_id: None,
                    stand_in_conversation_id: None,
                    metadata: json!({}),
                };
                bind_context_on(tx, "12", "ISSUE-1", 9, &input, Some("original")).await
            })
            .await
            .unwrap();
        assert!(result.is_none());
        assert!(
            !writer
                .requests()
                .iter()
                .any(|q| q.sql.starts_with("UPDATE") || q.sql.starts_with("INSERT"))
        );
    }

    #[test]
    fn repeated_binding_skips_unchanged_metadata_but_preserves_other_fields() {
        let stored = json!({"keep":1,"context":{"a":1,"b":2}});
        let same = json!({"context":{"b":2,"a":1}});
        assert_eq!(
            merge_metadata(stored.clone(), same.as_object().unwrap()),
            None
        );
        let changes = json!({"added":null,"context":{"c":3}});
        assert_eq!(
            merge_metadata(stored, changes.as_object().unwrap()),
            Some(json!({"keep":1,"added":null,"context":{"c":3}}))
        );
        assert_eq!(
            merge_metadata(Value::Null, changes.as_object().unwrap()),
            Some(changes)
        );
    }

    #[test]
    fn binding_devices_follow_python_set_iteration() {
        let aliases = ["alpha", "beta", "gamma", "alpha"].map(String::from);
        assert_eq!(
            super::binding_device_literals(aliases.to_vec()),
            "'beta', 'gamma', 'alpha'"
        );
    }
}
