// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Transactional persistence for binding a Runtime session to one Issue.
//!
//! Mirrors `LoopItemService._bind_task` (`app/services/loop_items/service.py`)
//! and `require_conversation_reservation`
//! (`app/services/loop_items/stand_in_conversations.py`). The caller supplies
//! the already-authorized Issue row and the request metadata; this module owns
//! the row lock, the caller's owned-device identity expansion, the active
//! binding refresh or insert, the collaborator row, and the post-write read.

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_device_identity::{
    DeviceKindRow, kinds_device_query, resolve_owned_device_alias_on,
    unambiguous_device_identity_ids,
};

use crate::project_store;
use crate::sql_support::StatementArg;

use super::loop_columns::CLOUD_CONTEXT_COLUMNS;
use super::loop_repository::{BindingRow, TaskItemFullRow};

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
    /// `422 "Issue recipient must be an active user"`.
    ActiveUserRequired,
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

/// `LoopItemService._bind_task(..., allow_automated_stage=False)`.
pub async fn bind_on<T>(
    transaction: &mut T,
    item: &TaskItemFullRow,
    item_id: &str,
    user_id: i32,
    input: &TaskBindingInput<'_>,
) -> MysqlResult<Result<BindingRow, TaskBindingRejection>>
where
    T: MysqlTransaction,
{
    // `_get_item_row(for_update=True)`.
    if !lock_task_item_on(transaction, item_id).await? {
        return Ok(Err(TaskBindingRejection::TodoNotFound));
    }

    let timestamp = crate::project_chat_message::database_timestamp(chrono::Utc::now().naive_utc())
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string();
    let device_ids = owned_device_aliases_on(transaction, user_id, input.device_id).await?;

    if input.stand_in_conversation_id.is_some()
        && let Some(rejection) =
            conversation_reservation_on(transaction, item, item_id, user_id, input, &device_ids)
                .await?
    {
        return Ok(Err(rejection));
    }

    let bindings =
        active_task_bindings_locked_on(transaction, user_id, &device_ids, input.task_id).await?;
    let active = bindings.first();
    for duplicate in bindings.iter().skip(1) {
        unlink_binding_on(transaction, &duplicate.id, &timestamp).await?;
    }
    if let Some(active) = active {
        if active.loop_item_id.as_deref() == Some(item_id) {
            if let Some(title) = input.task_title.filter(|title| !title.is_empty())
                && active.task_title.as_deref() != Some(title)
            {
                set_binding_title_on(transaction, &active.id, title).await?;
            }
            if input
                .metadata
                .as_object()
                .is_some_and(|map| !map.is_empty())
            {
                merge_binding_metadata_on(transaction, &active.id, &input.metadata).await?;
            }
            if let Some(rejection) = ensure_collaborator_on(transaction, item, user_id).await? {
                return Ok(Err(rejection));
            }
            return Ok(Ok(binding_by_id_on(transaction, &active.id).await?));
        }
        unlink_binding_on(transaction, &active.id, &timestamp).await?;
    }

    let metadata = if input.metadata.as_object().is_some_and(|map| map.is_empty()) {
        Value::Null
    } else {
        input.metadata.clone()
    };
    let id = project_store::insert(
        transaction,
        "execution",
        json!({
            "cloud_project_id": item.cloud_project_id,
            "loop_item_id": item_id,
            "task_user_id": user_id,
            "device_id": input.device_id,
            "task_id": input.task_id,
            "task_title": input.task_title,
            "backend_task_id": input.backend_task_id,
            "linked_by_user_id": user_id,
            "linked_at": timestamp,
            "metadata": metadata,
        }),
    )
    .await?;
    if let Some(rejection) = ensure_collaborator_on(transaction, item, user_id).await? {
        return Ok(Err(rejection));
    }
    Ok(Ok(binding_by_id_on(transaction, &id).await?))
}

/// `_get_item_row(for_update=True)` presence check.
async fn lock_task_item_on<T: MysqlTransaction>(
    transaction: &mut T,
    item_id: &str,
) -> MysqlResult<bool> {
    #[derive(FromMysqlRow)]
    struct LockedRow {
        #[allow(dead_code, reason = "presence-only probe")]
        id: String,
    }
    let row: Option<LockedRow> = transaction
        .fetch_optional(
            "SELECT loop_items.id \nFROM loop_items \nWHERE loop_items.id = ? \
             AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
             ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \n LIMIT 1 FOR UPDATE",
            (item_id,),
        )
        .await?;
    Ok(row.is_some())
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

/// `resolve_owned_device_alias(...) is None` guard.
async fn resolve_owned_device_on<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i32,
    device_id: &str,
) -> MysqlResult<bool> {
    let resolved = {
        let mut query = &mut *transaction;
        resolve_owned_device_alias_on(&mut query, i64::from(user_id), device_id).await?
    };
    Ok(resolved.is_some())
}

/// `require_conversation_reservation` (`stand_in_conversations.py`).
async fn conversation_reservation_on<T: MysqlTransaction>(
    transaction: &mut T,
    item: &TaskItemFullRow,
    item_id: &str,
    user_id: i32,
    input: &TaskBindingInput<'_>,
    device_ids: &[String],
) -> MysqlResult<Option<TaskBindingRejection>> {
    if item.cloud_project_id.is_empty() {
        return Ok(Some(TaskBindingRejection::StandInRequiresProject));
    }
    if !resolve_owned_device_on(transaction, user_id, input.device_id).await? {
        return Ok(Some(TaskBindingRejection::ActiveDeviceRequired));
    }
    let conversation = input.stand_in_conversation_id.unwrap_or_default();
    #[derive(FromMysqlRow)]
    struct ReservationRow {
        task_id: String,
        device_id: String,
    }
    let reservations: Vec<ReservationRow> = transaction
        .fetch_all(
            "SELECT loop_items.task_id AS task_id, loop_items.device_id AS device_id \
             \nFROM loop_items \n\
             WHERE loop_items.cloud_project_id = ? AND loop_items.loop_item_id = ? \
             AND loop_items.task_user_id = ? \
             AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
             ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
             AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN \
             ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
             AND (JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, \
             '$.stand_in_conversation_id')) = ? OR loop_items.task_id = ?) \
             AND loop_items.resource_type IN ('execution') FOR UPDATE",
            (
                item.cloud_project_id.as_str(),
                item_id,
                user_id,
                conversation,
                conversation,
            ),
        )
        .await?;
    for reservation in reservations {
        let same_device =
            input.device_id == reservation.device_id || device_ids.contains(&reservation.device_id);
        if reservation.task_id != input.task_id || !same_device {
            return Ok(Some(TaskBindingRejection::ConversationReserved));
        }
    }
    Ok(None)
}

/// `active_task_binding_query(..., lock=True).all()`.
async fn active_task_bindings_locked_on<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i32,
    device_ids: &[String],
    task_id: &str,
) -> MysqlResult<Vec<BindingRow>> {
    let placeholders = vec!["?"; device_ids.len()].join(", ");
    let sql = format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.task_id = ? AND loop_items.task_user_id = ? \
         AND loop_items.device_id IN ({placeholders}) \
         AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('execution') \
         ORDER BY loop_items.linked_at DESC, loop_items.id DESC FOR UPDATE"
    );
    let mut args: Vec<StatementArg> = vec![
        StatementArg::Str(task_id.to_owned()),
        StatementArg::Int(i64::from(user_id)),
    ];
    args.extend(device_ids.iter().cloned().map(StatementArg::Str));
    transaction.fetch_all(sql, args).await
}

/// `binding.unlinked_at = self._now()`.
async fn unlink_binding_on<T: MysqlTransaction>(
    transaction: &mut T,
    id: &str,
    timestamp: &str,
) -> MysqlResult<()> {
    transaction
        .execute(
            "UPDATE loop_items SET unlinked_at = ? WHERE loop_items.id = ? \
             AND loop_items.resource_type IN ('execution')",
            (timestamp, id),
        )
        .await?;
    Ok(())
}

/// `active.task_title = values.task_title`.
async fn set_binding_title_on<T: MysqlTransaction>(
    transaction: &mut T,
    id: &str,
    title: &str,
) -> MysqlResult<()> {
    transaction
        .execute(
            "UPDATE loop_items SET task_title = ? WHERE loop_items.id = ? \
             AND loop_items.resource_type IN ('execution')",
            (title, id),
        )
        .await?;
    Ok(())
}

/// `active.metadata_json = {**active.metadata_json, **metadata_updates}`.
async fn merge_binding_metadata_on<T: MysqlTransaction>(
    transaction: &mut T,
    id: &str,
    updates: &Value,
) -> MysqlResult<()> {
    transaction
        .execute(
            "UPDATE loop_items \
             SET metadata = JSON_MERGE_PATCH(COALESCE(metadata, JSON_OBJECT()), \
             CAST(? AS JSON)) WHERE loop_items.id = ? \
             AND loop_items.resource_type IN ('execution')",
            (updates.to_string(), id),
        )
        .await?;
    Ok(())
}

/// `ensure_collaborator(db, item, user_id, user_id, "task", commit=False)`.
///
/// The collaborator is the authenticated caller, so the non-local-provider
/// `require_cloud_project_role(Viewer)` check already held before this write.
async fn ensure_collaborator_on<T: MysqlTransaction>(
    transaction: &mut T,
    item: &TaskItemFullRow,
    user_id: i32,
) -> MysqlResult<Option<TaskBindingRejection>> {
    #[derive(FromMysqlRow)]
    struct ActiveRow {
        is_active: i8,
    }
    let user: Option<ActiveRow> = transaction
        .fetch_optional(
            "SELECT users.is_active FROM users WHERE users.id = ?",
            (user_id,),
        )
        .await?;
    if user.as_ref().is_none_or(|user| user.is_active == 0) {
        return Ok(Some(TaskBindingRejection::ActiveUserRequired));
    }
    #[derive(FromMysqlRow)]
    struct IdRow {
        #[allow(dead_code, reason = "presence-only probe")]
        id: String,
    }
    let existing: Option<IdRow> = transaction
        .fetch_optional(
            "SELECT loop_items.id FROM loop_items \nWHERE loop_items.loop_item_id = ? \
             AND loop_items.user_id = ? \
             AND loop_items.resource_type IN ('collaborator') \n LIMIT 1",
            (item.id.as_str(), user_id),
        )
        .await?;
    if existing.is_some() {
        return Ok(None);
    }
    project_store::insert(
        transaction,
        "collaborator",
        json!({
            "loop_item_id": item.id,
            "user_id": user_id,
            "source": "task",
            "added_by_user_id": user_id,
        }),
    )
    .await?;
    Ok(None)
}

/// `db.refresh(binding)`.
async fn binding_by_id_on<T: MysqlTransaction>(
    transaction: &mut T,
    id: &str,
) -> MysqlResult<BindingRow> {
    transaction
        .fetch_one(
            format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
                 WHERE loop_items.id = ? AND loop_items.resource_type IN ('execution')"
            ),
            (id,),
        )
        .await
}
