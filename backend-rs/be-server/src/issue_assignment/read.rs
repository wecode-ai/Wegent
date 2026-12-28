// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Atomic Issue read cursors and notification acknowledgement.
use super::*;
use crate::config::AuthConfig;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use brz_mysql::MysqlTransaction;
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal,
    transaction_outcome::{Completion, run},
};
use wegent_project_coordination::loop_tasks::{
    item_access::require_item_access,
    item_response::{content_revision, is_unread},
};

#[derive(serde::Serialize)]
struct ReadResponse {
    #[serde(flatten)]
    item: LoopItemResponse,
    notifications_marked_read: u64,
}

#[derive(Default, serde::Deserialize)]
struct Cursor {
    activity_sequence: Option<u64>,
    content_revision: Option<u64>,
}

#[brz_http_server::post("/api/v1/loop-items/:item_id/read")]
async fn mark_read(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    item_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Option<Value>,
) -> Result<ReadResponse, FastApiError> {
    mark_read_body(
        mysql,
        auth_config,
        user_reader,
        attachment_http,
        item_id,
        principal,
        body,
    )
    .await
}

async fn mark_read_body(
    mut mysql: &MysqlService,
    auth_config: &AuthConfig,
    user_reader: &Arc<dyn UserByIdReader>,
    attachment_http: &brz_http::Client,
    item_id: &str,
    principal: TransactionSessionUser,
    body: Option<Value>,
) -> Result<ReadResponse, FastApiError> {
    let cursor: Cursor = serde_json::from_value(
        body.filter(|v| !v.is_null())
            .unwrap_or_else(|| serde_json::json!({})),
    )
    .map_err(|error| FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, error.to_string()))?;
    let (actor, external, count) = run(
        mysql,
        async |tx| {
            let actor = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            if let Some(project) = find_external_project_on(&mut &mut *tx, item_id)
                .await
                .map_err(assignment_write_error)?
            {
                // External issues have no local read cursor. Release the session
                // before contacting the provider.
                return Ok(Completion::Rollback((actor, Some(project), 0)));
            }
            let item = repository::item_on(&mut &mut *tx, item_id, false)
                .await
                .map_err(assignment_write_error)?
                .ok_or_else(HttpError::todo_not_found)?;
            repository::require_access(&mut &mut *tx, &item, actor.id, None).await?;
            tx.execute(cursor_sql(item_id, actor.id, &cursor), ())
                .await
                .map_err(assignment_write_error)?;
            let current = repository::refresh_on(&mut &mut *tx, item_id)
                .await
                .map_err(assignment_write_error)?;
            let count = if current.metadata().is_some_and(|metadata| {
                !is_unread(metadata, actor.id)
                    && cursor
                        .content_revision
                        .is_none_or(|v| v >= content_revision(metadata) as u64)
            }) {
                let now = chrono::Utc::now();
                tx.execute(notifications_sql(item_id, actor.id, now), ())
                    .await
                    .map_err(assignment_write_error)?
                    .rows_affected
            } else {
                0
            };
            Ok(Completion::Commit((actor, None, count)))
        },
        FastApiError::internal,
    )
    .await?;
    if let Some(project) = external {
        let ctx = brz_http_server::Context::current();
        let http = attachment_http.with_context(&ctx);
        let reads = wegent_project_coordination::ExternalIssueReads {
            mysql,
            attachment_http: &http,
            jwt_key: &auth_config.jwt_key,
        };
        let item = wegent_project_coordination::loop_tasks::external_item(
            &reads, &project, item_id, &actor, true,
        )
        .await?;
        return Ok(ReadResponse {
            item,
            notifications_marked_read: 0,
        });
    }
    let user = actor.id;
    let item = repository::refresh_on(&mut mysql, item_id)
        .await
        .map_err(assignment_write_error)?;
    let access = require_item_access(mysql, &item, user).await?;
    Ok(ReadResponse {
        item: project_response(mysql, user_reader, &item, &actor, &access).await?,
        notifications_marked_read: count,
    })
}

fn cursor_sql(item_id: &str, user: i32, cursor: &Cursor) -> String {
    let base = "coalesce(loop_items.metadata, json_object())";
    let read = |path: &str, default: u32| {
        format!(
            "CAST(coalesce(json_unquote(json_extract({base}, '$.{path}')), '{default}') AS SIGNED INTEGER)"
        )
    };
    let set = |metadata: &str, key: &str, value: String| {
        let existing = format!("json_extract({metadata}, '$.{key}')");
        format!(
            "json_set({metadata}, '$.{key}', CASE WHEN (json_type({existing}) = 'OBJECT') THEN {existing} ELSE json_object() END, '$.{key}.\\\"{user}\\\"', {value})"
        )
    };
    let current = read("content_revision", 1);
    let seen = cursor
        .content_revision
        .map_or_else(|| current.clone(), |n| format!("least({current}, {n})"));
    let previous = read(&format!("read_revisions.\\\"{user}\\\""), 0);
    let mut expr = set(
        base,
        "read_revisions",
        format!("greatest(least({previous}, {current}), {seen})"),
    );
    if let Some(sequence) = cursor.activity_sequence {
        let previous = read(&format!("activity_read_sequences.\\\"{user}\\\""), 0);
        expr = set(
            &expr,
            "activity_read_sequences",
            format!("greatest({previous}, {sequence})"),
        );
    }
    format!(
        "UPDATE loop_items SET metadata={expr}, updated_at=loop_items.updated_at WHERE loop_items.id = {} AND loop_items.resource_type IN ('task')",
        quote_sql_literal(item_id)
    )
}

fn notifications_sql(item: &str, user: i32, now: chrono::DateTime<chrono::Utc>) -> String {
    let item = quote_sql_literal(item);
    let check = |key: &str| {
        let field = format!("JSON_EXTRACT(wework_notifications.payload, '$.\\\"{key}\\\"')");
        format!("CASE {field} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({field}) END = {item}")
    };
    format!(
        "UPDATE wework_notifications SET is_read=1, read_status_changed_at='{}' WHERE wework_notifications.user_id = {user} AND wework_notifications.is_read IS false AND ({} OR {})",
        now.format("%Y-%m-%d %H:%M:%S%.6f"),
        check("itemId"),
        check("issueId")
    )
}

#[test]
fn read_cursor_never_regresses_or_bumps_version() {
    let query = cursor_sql(
        "item",
        42,
        &Cursor {
            content_revision: Some(8),
            activity_sequence: Some(0),
        },
    );
    assert!(query.contains("greatest(least("));
    assert!(query.contains("activity_read_sequences"));
    assert!(query.contains("updated_at=loop_items.updated_at"));
    assert!(!query.contains("version="));
    assert!(!cursor_sql("item", 42, &Cursor::default()).contains("activity_read_sequences"));
}
