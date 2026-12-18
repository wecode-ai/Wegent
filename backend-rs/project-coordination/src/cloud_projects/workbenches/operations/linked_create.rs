// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Atomic association in the native Issue writer's transaction.

use super::super::{conflict, db, denied, enabled, fresh_id, storage::LIVE};
use super::{
    FastApiError, Value, field,
    links::{INSERT_LINK, link_key, resource_ref},
};
use brz_mysql::{FromMysqlRow, MysqlTransaction, MysqlTransactionService};

#[derive(FromMysqlRow)]
struct Binding {
    installation_id: String,
}

pub async fn link_created_issue(
    tx: &mut MysqlTransactionService,
    user: i32,
    project: i64,
    issue: &str,
    inserted: bool,
    request: &Value,
) -> Result<(), FastApiError> {
    if !enabled() {
        return Err(denied());
    }
    let session = field(request, "session", 64)?;
    let resource = resource_ref(&request["resource"])?;
    // The installation is never taken from the client. Lock the live session
    // and grants through commit so a concurrent disable cannot split the write.
    let binding: Binding = tx
        .fetch_optional(
            format!(
                "SELECT i.id COLLATE utf8mb4_unicode_ci AS installation_id {LIVE}
         WHERE s.id=? AND s.user_id=? AND CAST(i.parent_id AS SIGNED)=?
         AND JSON_CONTAINS(i.metadata->'$.config.approved',JSON_QUOTE('issues.create'))
         AND JSON_CONTAINS(i.metadata->'$.config.approved',JSON_QUOTE('resources.link')) FOR UPDATE"
            ),
            (session, user, project),
        )
        .await
        .map_err(db)?
        .ok_or_else(denied)?;
    let installation = binding.installation_id.as_str();
    let kind = field(&resource, "type", 64)?;
    let id = field(&resource, "id", 255)?;
    let serialized = resource.to_string();
    let key = link_key(installation, issue, kind, id);
    if !inserted {
        // Replays cannot add a different link to a previously created Issue.
        let same:Option<Binding>=tx.fetch_optional(
            "SELECT parent_id COLLATE utf8mb4_unicode_ci AS installation_id FROM loop_items
             WHERE resource_type='wb_link' AND storage_prefix=? AND parent_id=? AND loop_item_id=? AND metadata=CAST(? AS JSON) FOR UPDATE",
            (key,installation,issue,serialized)
        ).await.map_err(db)?;
        same.ok_or_else(conflict)?;
        return Ok(());
    }
    tx.execute(
        INSERT_LINK,
        (fresh_id(), installation, issue, serialized, key),
    )
    .await
    .map_err(db)?;
    Ok(())
}
