// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{MysqlResult, MysqlTransaction};

use super::{ExecutionRow, IssueEvent, Message, RuntimeIdentity, event_data};

// A failed or cancelled turn can also contain partial assistant output.
pub(super) fn notification_text(status: &str, identity: &IssueEvent<'_>) -> Option<String> {
    match status {
        "completed" => identity.final_text().map(str::to_owned),
        "failed" | "cancelled" => {
            let payload = identity.payload;
            let error = payload
                .get("error")
                .or_else(|| event_data(payload)?.get("error"))?;
            let message = error.get("message").unwrap_or(error);
            message.is_string().then(|| super::error_text(message))
        }
        _ => None,
    }
}

pub(super) async fn lifecycle_effects(
    tx: &mut impl MysqlTransaction,
    matched: Option<ExecutionRow>,
    previous_version: Option<i64>,
    identity: &IssueEvent<'_>,
    messages: Vec<Message>,
) -> MysqlResult<Effects> {
    let changed = previous_version.is_some()
        && item_version(tx, matched.as_ref())
            .await?
            .zip(previous_version)
            .is_some_and(|(current, previous)| current != previous);
    let detail = matched
        .as_ref()
        .filter(|row| !row.authorization_revoked())
        .and_then(|row| notification_text(row.status_or_empty(), identity))
        .unwrap_or_default();
    Ok(Effects {
        matched,
        changed,
        detail,
        messages,
        settled_reply: None,
    })
}

/// Reuse the normal stream lookup before writing the execution. A missing
/// activity can start the Issue and needs the same lock order as revocation.
pub(super) async fn prepare_chat<'a>(
    tx: &mut impl MysqlTransaction,
    execution: Option<&ExecutionRow>,
    identity: &RuntimeIdentity<'_>,
    user_id: i64,
    device_id: &'a str,
) -> MysqlResult<(super::ChatLookup<'a>, Option<i64>)> {
    use super::{ChatLookup, ChatProjectionDevices, event_seq};

    let deferred = ChatLookup::Deferred(user_id, device_id, None);
    let Some(row) = execution else {
        return Ok((deferred, None));
    };
    if row.authorization_revoked()
        || identity.settles_execution()
        || event_seq(identity.payload).is_none_or(|n| n <= row.last_event_seq.unwrap_or(0))
    {
        return Ok((deferred, before_event(tx, execution, identity).await?));
    }
    let Some(devices) = ChatProjectionDevices::resolve(tx, user_id, device_id).await? else {
        return Ok((ChatLookup::Unavailable, item_version(tx, execution).await?));
    };
    let (id, _) = devices
        .streaming_candidate(tx, &identity.runtime_task_id, None)
        .await?;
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
