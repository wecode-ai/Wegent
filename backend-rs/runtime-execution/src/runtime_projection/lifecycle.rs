// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{MysqlResult, MysqlTransaction};

use super::{ExecutionRow, RuntimeIdentity};

/// Reuse the normal stream lookup before writing the execution. A missing
/// activity can start the Issue and needs the same lock order as revocation.
pub(super) async fn prepare_chat<'a>(
    tx: &mut impl MysqlTransaction,
    execution: Option<&ExecutionRow>,
    devices: Option<super::ChatProjectionDevices<'a>>,
    identity: &RuntimeIdentity<'_>,
    user_id: i64,
    device_id: &'a str,
) -> MysqlResult<(super::ChatLookup<'a>, Option<i64>)> {
    use super::{ChatLookup, event_seq, non_binding_runtime_event};

    let deferred = ChatLookup::Deferred(user_id, device_id);
    let Some(row) = execution else {
        // Only an ordinary, nonterminal miss rules out the recovery lookup.
        // Metadata skipped it, a manager can search its parent, and terminal
        // recovery reads fresh state after a concurrent acknowledgement.
        if non_binding_runtime_event(identity.event_name)
            || identity.settles_execution()
            || identity.runtime_task_id.ends_with("-manager-initial")
        {
            return Ok((deferred, None));
        }
        return Ok((
            devices.map_or(ChatLookup::Unavailable, ChatLookup::Unbound),
            None,
        ));
    };
    if row.authorization_revoked()
        || identity.settles_execution()
        || event_seq(identity.payload).is_none_or(|n| n <= row.last_event_seq.unwrap_or(0))
    {
        return Ok((deferred, before_event(tx, execution, identity).await?));
    }
    let Some(devices) = devices else {
        return Ok((ChatLookup::Unavailable, item_version(tx, execution).await?));
    };
    let id = devices.streaming_id(tx, &identity.runtime_task_id).await?;
    let version = if id.is_none() {
        lock_issue_version(tx, row.loop_item_id.as_deref()).await?
    } else {
        item_version(tx, execution).await?
    };
    Ok((ChatLookup::Stream(devices, id), version))
}

/// Terminal writers follow the same Issue -> execution -> activity order as
/// revocation. Streaming events retain their ordinary non-locking version read.
pub(super) async fn before_event(
    tx: &mut impl MysqlTransaction,
    execution: Option<&ExecutionRow>,
    identity: &RuntimeIdentity<'_>,
) -> MysqlResult<Option<i64>> {
    if identity.settles_execution() {
        return lock_issue_version(tx, execution.and_then(|row| row.loop_item_id.as_deref())).await;
    }
    item_version(tx, execution).await
}

pub async fn lock_issue_version(
    tx: &mut impl MysqlTransaction,
    issue_id: Option<&str>,
) -> MysqlResult<Option<i64>> {
    let Some(id) = issue_id.filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    tx.fetch_optional(
        "SELECT version FROM loop_items WHERE id=? AND resource_type='task' FOR UPDATE",
        (id,),
    )
    .await
}

pub async fn item_version(
    tx: &mut impl MysqlTransaction,
    execution: Option<&ExecutionRow>,
) -> MysqlResult<Option<i64>> {
    let Some(id) = execution
        .and_then(|row| row.loop_item_id.as_deref())
        .filter(|id| !id.is_empty())
    else {
        return Ok(None);
    };
    let row: Option<brz_mysql::MysqlRow> = tx
        .fetch_optional(
            "SELECT version FROM loop_items WHERE id=? AND resource_type='task'",
            (id,),
        )
        .await?;
    row.map(|row| row.get_required("version")).transpose()
}

#[derive(Default)]
pub struct Effects {
    pub matched: Option<ExecutionRow>,
    pub changed: bool,
    pub detail: String,
    pub messages: Vec<super::Message>,
    pub settled_reply: Option<(String, i64)>,
}
