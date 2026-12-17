// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Current assignment events and their index share the Issue write transaction.

use std::collections::BTreeMap;

use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::loop_tasks::{
    assignment_events::{active_events, member_type_key, uncancelled_events},
    human_task_binding::direct_human_assignment_id,
    loop_columns::CLOUD_CONTEXT_COLUMNS,
    loop_repository::{CommentRow, datetime_is_unset},
};
use wegent_project_participation::assignment_index::index_id;

use crate::background_jobs::project::store;
use crate::issue_write_schema::{LoopNodeSchema, json_literal};

/// The assignment command already holds the Issue row lock. These keys identify
/// the event stream and its author without taking additional ownership locks.
pub(super) struct Scope<'a> {
    pub(super) project: &'a str,
    pub(super) issue: &'a str,
    pub(super) actor: i32,
}

pub(super) struct NewAssignment<'a> {
    pub(super) member_type: &'a str,
    pub(super) member_id: &'a str,
    pub(super) name: &'a str,
    pub(super) workflow_step: &'a str,
    pub(super) notify: bool,
    pub(super) trigger: &'a str,
    pub(super) repeat: Repeat,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Repeat {
    Reuse,
    Redeliver,
    ProviderChange { expected_version: i64 },
}

impl Repeat {
    fn reuse(self, locked_version: i64) -> bool {
        match self {
            Self::Reuse => true,
            Self::Redeliver => false,
            // A competing writer already committed this change if our own
            // index update did not produce the expected next version.
            Self::ProviderChange { expected_version } => locked_version != expected_version,
        }
    }
}

pub(super) struct Assignment {
    pub(super) id: String,
    pub(super) created: bool,
}

struct Comment {
    event: CommentRow,
    metadata: Option<Json<Value>>,
}

async fn comments_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    issue_id: &str,
) -> MysqlResult<Vec<Comment>> {
    // Lock from the Issue identity index. Combining the subtype/deletion
    // predicates with the lock can touch uncommitted rows on other Issues.
    let rows: Vec<MysqlRow> = tx
        .fetch_all(
            format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items \
                 WHERE loop_items.loop_item_id IN ({}) \
                 ORDER BY loop_items.created_at, loop_items.id FOR UPDATE",
                quote_sql_literal(issue_id),
            ),
            (),
        )
        .await?;
    let mut comments = Vec::new();
    for row in rows {
        if row.get_required::<String>("loop_items_resource_type")? != "comment"
            || !datetime_is_unset(row.get("loop_items_deleted_at")?)
        {
            continue;
        }
        let metadata: Option<Json<Value>> = row.get("loop_items_metadata")?;
        if metadata
            .as_ref()
            .and_then(|value| value.0["event_type"].as_str())
            != Some("assignment")
        {
            continue;
        }
        comments.push(Comment {
            event: CommentRow::from_mysql_row(row)?,
            metadata,
        });
    }
    Ok(comments)
}

pub(super) async fn record(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    input: &NewAssignment<'_>,
) -> MysqlResult<(Assignment, Option<LoopNodeSchema>)> {
    let issue = quote_sql_literal(scope.issue);
    let (locked_version,): (i64,) = tx
        .fetch_one(
            format!(
                "SELECT loop_items.version FROM loop_items \
                 WHERE loop_items.id = {issue} AND loop_items.resource_type IN ('task') FOR UPDATE",
            ),
            (),
        )
        .await?;
    let (events, raw_metadata): (Vec<_>, Vec<_>) = comments_on(tx, scope.issue)
        .await?
        .into_iter()
        .map(|comment| (comment.event, comment.metadata))
        .unzip();
    let active = uncancelled_events(&events);
    let member = input.member_id.trim();
    let step = input.workflow_step.trim();
    let matches_member =
        |event: &wegent_project_coordination::loop_tasks::assignment_events::ActiveEvent<'_>| {
            member_type_key(event.metadata.target_type.as_deref()) == input.member_type
                && event.metadata.target_id.as_deref() == Some(member)
                && event
                    .metadata
                    .workflow_step
                    .as_deref()
                    .unwrap_or_default()
                    .trim()
                    == step
        };
    if let Some(existing) = active.iter().rev().find(|event| matches_member(event))
        && input.repeat.reuse(locked_version)
        && (existing.metadata.trigger.as_deref() != Some("default") || input.trigger == "default")
    {
        return Ok((
            Assignment {
                id: existing.comment.id.clone(),
                created: false,
            },
            None,
        ));
    }

    // The target's name is captured when writing the event. A matching
    // immutable event keeps the name from its original assignment.
    let target_name = input.name;
    let schema = LoopNodeSchema::load(tx).await?;
    let mut cancellations = Vec::new();
    if input.member_type == "human" && step.is_empty() {
        let mut active = active.into_iter().peekable();
        for (event, raw) in events.iter().zip(raw_metadata) {
            if !active
                .peek()
                .is_some_and(|next| next.comment.id == event.id)
            {
                continue;
            }
            let previous = active.next().expect("peeked the next active event");
            let previous_step = previous
                .metadata
                .workflow_step
                .as_deref()
                .unwrap_or_default();
            if !previous_step.is_empty()
                || input.repeat == Repeat::Redeliver && !matches_member(&previous)
            {
                continue;
            }
            if let Some(Json(mut raw)) = raw
                && let Some(receipt) = raw["dispatch_receipt"].as_object_mut()
            {
                receipt.insert("state".into(), json!("cancelled"));
                receipt.insert("reasonCode".into(), json!("superseded"));
                receipt.insert("updatedAt".into(), json!(Utc::now().to_rfc3339()));
                update_comment(tx, &event.id, &raw).await?;
            }
            cancellations.push(json!({
                "event_type": "assignment",
                "action": "unassign",
                "assignment_event_id": event.id,
                "target_type": previous.metadata.target_type,
                "target_id": previous.metadata.target_id,
                "workflow_step": previous_step,
                "notify": false,
                "trigger": "reassignment",
            }));
        }
    }
    for cancellation in cancellations {
        insert_comment(tx, &schema, scope, &store::id(), &cancellation).await?;
    }
    let id = store::id();
    let mut event = json!({
        "event_type": "assignment",
        "action": "assign",
        "target_type": input.member_type,
        "target_id": member,
        "target_name": target_name,
        "workflow_step": step,
        "notify": input.notify,
        "trigger": input.trigger,
        "receipt_tracking": true,
    });
    insert_comment(tx, &schema, scope, &id, &event).await?;
    if input.member_type == "human"
        && input.notify
        && input.workflow_step.is_empty()
        && input.trigger != "collaboration_round"
    {
        event["dispatch_receipt"] = json!({
            "projectId": scope.project,
            "issueId": scope.issue,
            "humanAssignmentId": direct_human_assignment_id(scope.issue, &id),
            "ownerUserId": member.parse::<i64>().unwrap_or_default(),
            "state": "queued",
            "reasonCode": "awaiting_device_ack",
            "runtimeTaskId": null,
            "deliveryId": null,
            "updatedAt": Utc::now().to_rfc3339(),
        });
        update_comment(tx, &id, &event).await?;
    }
    refresh_index(tx, &schema, scope.issue).await?;
    Ok((Assignment { id, created: true }, Some(schema)))
}

async fn update_comment(
    tx: &mut brz_mysql::MysqlTransactionService,
    id: &str,
    metadata: &Value,
) -> MysqlResult<()> {
    tx.execute(
        format!(
            "UPDATE loop_items SET metadata={}, updated_at=now() WHERE loop_items.id = {}",
            json_literal(metadata),
            quote_sql_literal(id),
        ),
        (),
    )
    .await?;
    Ok(())
}

async fn insert_comment(
    tx: &mut brz_mysql::MysqlTransactionService,
    schema: &LoopNodeSchema,
    scope: &Scope<'_>,
    id: &str,
    metadata: &Value,
) -> MysqlResult<()> {
    schema
        .insert(
            tx,
            BTreeMap::from([
                ("id", quote_sql_literal(id)),
                ("resource_type", "'comment'".into()),
                ("cloud_project_id", quote_sql_literal(scope.project)),
                ("loop_item_id", quote_sql_literal(scope.issue)),
                ("created_by_user_id", scope.actor.to_string()),
                ("updated_by_user_id", scope.actor.to_string()),
                ("status", "'active'".into()),
                ("metadata", json_literal(metadata)),
            ]),
        )
        .await
}

async fn refresh_index(
    tx: &mut brz_mysql::MysqlTransactionService,
    schema: &LoopNodeSchema,
    issue_id: &str,
) -> MysqlResult<()> {
    let comments: Vec<_> = comments_on(tx, issue_id)
        .await?
        .into_iter()
        .map(|comment| comment.event)
        .collect();
    let parent_id = quote_sql_literal(issue_id);
    tx.execute(
        format!(
            "DELETE FROM loop_items WHERE loop_items.parent_id = {parent_id} \
             AND loop_items.resource_type = 'assignment_index' \
             AND loop_items.resource_type IN ('assignment_index')",
        ),
        (),
    )
    .await?;
    schema
        .insert(
            tx,
            BTreeMap::from([
                (
                    "id",
                    quote_sql_literal(&index_id("assignment-index", issue_id)),
                ),
                ("resource_type", "'assignment_index'".into()),
                ("parent_id", parent_id.clone()),
            ]),
        )
        .await?;
    for (position, event) in active_events(&comments).into_iter().enumerate() {
        schema
            .insert(
                tx,
                BTreeMap::from([
                    (
                        "id",
                        quote_sql_literal(&index_id("active-assignment", &event.comment.id)),
                    ),
                    ("resource_type", "'assignment_index'".into()),
                    ("parent_id", parent_id.clone()),
                    ("loop_item_id", quote_sql_literal(&event.comment.id)),
                    ("sort_order", position.to_string()),
                ]),
            )
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Repeat;

    #[test]
    fn only_the_first_writer_replaces_a_returning_owners_active_assignment() {
        let change = Repeat::ProviderChange {
            expected_version: 8,
        };
        assert!(!change.reuse(8));
        assert!(change.reuse(9));
        assert!(Repeat::Reuse.reuse(9));
        assert!(!Repeat::Redeliver.reuse(9));
    }
}
