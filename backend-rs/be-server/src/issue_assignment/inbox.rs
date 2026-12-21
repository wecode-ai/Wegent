// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{MysqlResult, MysqlTransaction};
use serde_json::json;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;

use super::journal::Scope;
use crate::issue_write_schema::json_literal;

/// Stage the new durable wakeup on the assignment transaction, preserving the
/// shared Issue-to-recipient lock order. The inbox cursor is flushed alongside
/// the Issue version update before the transaction commits.
pub(super) async fn stage(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    recipient: i32,
    assignment: &str,
) -> MysqlResult<InboxAdvance> {
    Ok(stage_assignment(tx, scope, recipient, assignment).await?.0)
}

pub(super) async fn stage_assignment(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    recipient: i32,
    assignment: &str,
) -> MysqlResult<(InboxAdvance, brz_mysql::MysqlRow)> {
    let payload = json!({
        "assignmentId": assignment,
        "itemId": scope.issue,
        "projectId": scope.project
    });
    stage_with_issue(tx, scope.issue, recipient, payload).await
}

/// Lock the Issue before its recipient inbox for both mentions and assignments.
pub(crate) async fn stage_wakeup(
    tx: &mut impl MysqlTransaction,
    issue: &str,
    recipient: i32,
    payload: serde_json::Value,
) -> MysqlResult<InboxAdvance> {
    Ok(stage_with_issue(tx, issue, recipient, payload).await?.0)
}

/// Creation needs the stored defaults from the same locked row for the notice.
pub(crate) async fn stage_with_issue(
    tx: &mut impl MysqlTransaction,
    issue: &str,
    recipient: i32,
    payload: serde_json::Value,
) -> MysqlResult<(InboxAdvance, brz_mysql::MysqlRow)> {
    let item_id = quote_sql_literal(issue);
    let item: brz_mysql::MysqlRow = tx
        .fetch_one(
            format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items \
                 WHERE loop_items.id = {item_id} FOR UPDATE",
            ),
            (),
        )
        .await?;
    let _: (i32,) = tx
        .fetch_one(
            format!(
                "SELECT users.id AS users_id FROM users \
                 WHERE users.id = {recipient} LIMIT 1 FOR UPDATE"
            ),
            (),
        )
        .await?;
    let inbox = quote_sql_literal(&format!("stand-in-inbox:{recipient}"));
    tx.execute(
        format!(
            "INSERT INTO loop_items (id, resource_type, project_space, description, \
             next_item_number, user_id, sort_order, assignee_agent_id, version, created_at, \
             updated_at) VALUES ({inbox}, 'stand_in_issue_inbox', 'default', '', 1, \
             {recipient}, 0, '', 1, now(), now()) AS new ON DUPLICATE KEY UPDATE id = {inbox}"
        ),
        (),
    )
    .await?;
    let row: brz_mysql::MysqlRow = tx
        .fetch_one(
            format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {inbox} \
                 AND loop_items.resource_type IN ('stand_in_issue_inbox') FOR UPDATE"
            ),
            (),
        )
        .await?;
    let sequence: i64 = row.get_required("loop_items_next_item_number")?;
    let mut sorted = payload.clone();
    sorted.sort_all_objects();
    let canonical = wegent_python_compat::py_json::python_dumps(&sorted);
    let event_id = crate::hex_sha256(format!("stand-in:{recipient}:{canonical}").as_bytes());
    let event_id = quote_sql_literal(&event_id);
    let payload = json_literal(&payload);
    tx.execute(
        format!(
            "INSERT INTO loop_items (id, resource_type, project_space, parent_id, description, \
             next_item_number, user_id, sort_order, assignee_agent_id, metadata, version, \
             created_at, updated_at) VALUES ({event_id}, 'stand_in_issue_event', 'default', \
             {inbox}, '', 1, {recipient}, {sequence}, '', {payload}, 1, now(), now()) AS new \
             ON DUPLICATE KEY UPDATE id = {event_id}"
        ),
        (),
    )
    .await?;
    Ok((InboxAdvance { inbox, sequence }, item))
}

pub(crate) struct InboxAdvance {
    inbox: String,
    sequence: i64,
}

impl InboxAdvance {
    pub(crate) async fn flush(&self, tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
        tx.execute(
            format!(
                "UPDATE loop_items SET next_item_number={}, updated_at=now() WHERE loop_items.id = {}",
                self.sequence + 1,
                self.inbox,
            ),
            (),
        )
        .await?;
        Ok(())
    }
}
