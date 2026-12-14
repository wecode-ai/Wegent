//! Current assignment nodes reuse the existing loop_items parent/type index.
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlService, MysqlTransaction};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

use wegent_http_compat::FastApiError;
use wegent_project_coordination::loop_node_storage;
use wegent_project_coordination::loop_tasks::loop_repository::{CommentRow, item_comments_query};
use wegent_project_coordination::loop_tasks::{
    assignment_events::active_events, item_access::assignment_error as internal,
};

const INDEX_QUERY: &str = "SELECT id FROM loop_items WHERE id = ? AND resource_type = 'assignment_index' AND version >= 2";

pub fn index_id(kind: &str, id: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{kind}:{id}").as_bytes()))
}

#[derive(FromMysqlRow)]
struct IndexRow {
    #[allow(dead_code, reason = "presence-only lookup")]
    id: String,
}

pub async fn ensure_active_index(mysql: &MysqlService, item_id: &str) -> Result<(), FastApiError> {
    let marker = index_id("assignment-index", item_id);
    let initialized: Option<IndexRow> = mysql
        .fetch_optional(INDEX_QUERY, (marker.as_str(),))
        .await
        .map_err(internal)?;
    if initialized.is_some() {
        return Ok(());
    }
    // Legacy Issues are initialized once, under the same lock as assignment changes.
    // The normal path above and all subsequent receipt requests use only indexed reads.
    let exists = mysql
        .with_transaction(async |tx| initialize_index(tx, item_id, &marker).await)
        .await
        .map_err(internal)?;
    if exists {
        Ok(())
    } else {
        Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Issue not found",
        ))
    }
}

async fn initialize_index<T: MysqlTransaction>(
    tx: &mut T,
    item_id: &str,
    marker: &str,
) -> MysqlResult<bool> {
    let issue: Option<IndexRow> = tx
        .fetch_optional(
            "SELECT id FROM loop_items WHERE id = ? AND resource_type = 'task' FOR UPDATE",
            (item_id,),
        )
        .await?;
    if issue.is_none() {
        return Ok(false);
    }
    let initialized: Option<IndexRow> = tx
        .fetch_optional(format!("{INDEX_QUERY} FOR UPDATE"), (marker,))
        .await?;
    if initialized.is_some() {
        return Ok(true);
    }
    // Version 1 indexes may predate a Rust automation assignment that did not
    // maintain them. Rebuild once from the authoritative event stream.
    refresh_active_index(tx, item_id).await?;
    Ok(true)
}

/// The caller holds the Issue lock; events and their index commit together.
async fn refresh_active_index<T: MysqlTransaction>(tx: &mut T, item_id: &str) -> MysqlResult<()> {
    let comments: Vec<CommentRow> = tx
        .fetch_all(format!("{} FOR UPDATE", item_comments_query()), (item_id,))
        .await?;
    let required = loop_node_storage::required_columns(tx).await?;
    rebuild_active_index(tx, item_id, &comments, &required).await
}

/// Use the locked Issue's current event stream and transaction-local schema.
pub async fn rebuild_active_index(
    tx: &mut impl MysqlTransaction,
    item_id: &str,
    comments: &[CommentRow],
    required: &HashSet<String>,
) -> MysqlResult<()> {
    let marker = index_id("assignment-index", item_id);
    let (marker_insert, assignment_insert) = index_insert_statements(required);
    tx.execute(
        "DELETE FROM loop_items WHERE parent_id = ? AND resource_type = 'assignment_index'",
        (item_id,),
    )
    .await?;
    for (position, event) in active_events(comments).into_iter().enumerate() {
        tx.execute(
            &assignment_insert,
            (
                index_id("active-assignment", &event.comment.id),
                item_id,
                position as i64,
                event.comment.id.as_str(),
            ),
        )
        .await?;
    }
    tx.execute(&marker_insert, (marker.as_str(), item_id, 0i64))
        .await?;
    Ok(())
}

fn index_insert_statements(required: &HashSet<String>) -> (String, String) {
    let mut columns = vec![
        "id",
        "resource_type",
        "parent_id",
        "description",
        "version",
        "sort_order",
        "project_space",
        "assignee_agent_id",
        "next_item_number",
        "created_at",
        "updated_at",
    ];
    let mut values = vec![
        "?",
        "'assignment_index'",
        "?",
        "''",
        "2",
        "?",
        "'default'",
        "''",
        "1",
        "UTC_TIMESTAMP()",
        "UTC_TIMESTAMP()",
    ];
    let marker = loop_node_storage::insert_sql(&columns, &values, required);
    columns.push("loop_item_id");
    values.push("?");
    let assignment = loop_node_storage::insert_sql(&columns, &values, required);
    (marker, assignment)
}

/// The caller has just inserted the Issue and its first assignment in this transaction.
pub async fn initialize_first_assignment(
    tx: &mut impl MysqlTransaction,
    required: &HashSet<String>,
    item_id: &str,
    assignment_id: &str,
) -> MysqlResult<()> {
    let (marker_insert, assignment_insert) = index_insert_statements(required);
    let active = index_id("active-assignment", assignment_id);
    tx.execute(
        &assignment_insert,
        (active.as_str(), item_id, 0i64, assignment_id),
    )
    .await?;
    let marker = index_id("assignment-index", item_id);
    tx.execute(&marker_insert, (marker.as_str(), item_id, 0i64))
        .await?;
    Ok(())
}
