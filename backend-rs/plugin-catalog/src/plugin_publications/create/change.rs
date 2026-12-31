// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Submitter transitions on an existing publication.
use super::{
    Upload, conflict, db_error, invalid, lock_active, lock_submitter, record_event, start_upload,
    valid_version,
};
use crate::{
    http_compat::FastApiError,
    plugin_publications::{TERMINAL_PUBLICATION_STATUSES, detail, upload},
    plugin_release_publish::close_merge_request,
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::Value;

#[derive(FromMysqlRow)]
struct Current {
    id: i64,
    source_plugin_id: i64,
    current_revision: i64,
    aggregate_status: String,
    merge_request_iid: i64,
    merge_request_status: String,
}

async fn current(
    tx: &mut impl MysqlTransaction,
    user: i64,
    request: i64,
) -> Result<Current, FastApiError> {
    upload::lock(
        tx,
        user,
        request,
        None,
        ", p.source_plugin_id,p.aggregate_status,r.merge_request_iid,r.merge_request_status",
    )
    .await
}

pub(in crate::plugin_publications) async fn withdraw(
    tx: &mut impl MysqlTransaction,
    user: i64,
    request: i64,
) -> Result<Value, FastApiError> {
    let row = current(tx, user, request).await?;
    if row.aggregate_status == "withdrawn" {
        return detail::completed(tx, user, request).await;
    }
    if !detail::can_withdraw(&row.aggregate_status) {
        return Err(conflict("Publication request can no longer be withdrawn"));
    }
    if row.merge_request_iid != 0 {
        close_merge_request(row.merge_request_iid)
            .await
            .map_err(|_| {
                FastApiError::detail(
                    StatusCode::BAD_GATEWAY,
                    "MR could not be closed; publication was not withdrawn",
                )
            })?;
    }
    tx.execute(
        "UPDATE plugin_publication_requests p JOIN plugin_publication_revisions r ON r.id=p.current_revision_id \
         SET p.aggregate_status='withdrawn',r.status='withdrawn',p.updated_at=UTC_TIMESTAMP(6), \
         r.updated_at=UTC_TIMESTAMP(6),r.merge_request_status=IF(r.merge_request_iid=0,r.merge_request_status,'closed') \
         WHERE p.id=? AND r.id=?",
        (request,row.id)
    ).await.map_err(db_error)?;
    record_event(
        tx,
        row.id,
        user,
        "request.withdrawn",
        "Publication request withdrawn",
        serde_json::json!({}),
    )
    .await?;
    // Project generated event IDs and the timeline on the writer before releasing the lock.
    detail::completed(tx, user, request).await
}

pub(in crate::plugin_publications) async fn revise(
    tx: &mut impl MysqlTransaction,
    user: i64,
    request: i64,
    input: &Value,
    source_date: NaiveDateTime,
) -> Result<Value, FastApiError> {
    lock_submitter(tx, user).await?;
    let row = current(tx, user, request).await?;
    if !detail::can_create_revision(&row.aggregate_status) {
        return Err(conflict(
            "A new revision is not allowed in the current state",
        ));
    }
    if row.merge_request_iid != 0
        && !matches!(row.merge_request_status.as_str(), "closed" | "merged")
    {
        close_merge_request(row.merge_request_iid)
            .await
            .map_err(|_| {
                FastApiError::detail(
                    StatusCode::BAD_GATEWAY,
                    "The previous MR could not be closed; a new revision was not created",
                )
            })?;
        tx.execute("UPDATE plugin_publication_revisions SET merge_request_status='closed',updated_at=UTC_TIMESTAMP(6) WHERE id=?",(row.id,)).await.map_err(db_error)?;
    }
    if TERMINAL_PUBLICATION_STATUSES.contains(&row.aggregate_status.as_str())
        && lock_active(tx, user)
            .await?
            .contains(&(row.source_plugin_id,))
    {
        return Err(conflict(
            "This personal plugin already has another active publication request",
        ));
    }
    if !valid_version(input["requestedVersion"].as_str().unwrap()) {
        return Err(invalid("Plugin version must be SemVer"));
    }
    let upload = Upload {
        request,
        plugin: row.source_plugin_id,
        user,
        number: row.current_revision + 1,
        mode: None,
    };
    start_upload(tx, upload, input, source_date).await
}
