// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Current assignment events and their index share the Issue write transaction.

use std::{collections::BTreeMap, sync::Arc};

use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::loop_tasks::{
    assignment_events::{active_events, member_type_key, uncancelled_events},
    human_task_binding::direct_human_assignment_id,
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
    ProviderChange,
}

pub(super) struct Assignment {
    pub(super) id: String,
    pub(super) created: bool,
}

pub(super) struct Comment {
    pub(super) event: CommentRow,
    metadata: Option<Json<Value>>,
}

pub(super) async fn comments_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    issue_id: &str,
) -> MysqlResult<Vec<Comment>> {
    // Lock from the Issue identity index. Combining the subtype/deletion
    // predicates with the lock can touch uncommitted rows on other Issues.
    let rows: Vec<MysqlRow> = tx
        .fetch_all(
            format!(
                "SELECT id AS loop_items_id, resource_type AS loop_items_resource_type, \
                 deleted_at AS loop_items_deleted_at, loop_item_id AS loop_items_loop_item_id, \
                 created_by_user_id AS loop_items_created_by_user_id, created_at AS loop_items_created_at, \
                 updated_at AS loop_items_updated_at, metadata AS loop_items_metadata, \
                 NULL AS loop_items_description FROM loop_items \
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
    schema: Option<Arc<LoopNodeSchema>>,
) -> MysqlResult<(Assignment, Option<Arc<LoopNodeSchema>>)> {
    record_with_context(tx, scope, input, None, schema).await
}

/// External label updates already resolve the recipient and inspect the
/// index table in this transaction. Keep the event tied to that snapshot.
pub(super) async fn record_with_context(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    input: &NewAssignment<'_>,
    resolved_user: Option<&super::repository::User>,
    schema: Option<Arc<LoopNodeSchema>>,
) -> MysqlResult<(Assignment, Option<Arc<LoopNodeSchema>>)> {
    let issue = quote_sql_literal(scope.issue);
    let _: (String,) = tx
        .fetch_one(
            format!(
                "SELECT loop_items.id AS loop_items_id FROM loop_items \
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
        && input.repeat == Repeat::Reuse
        && input.trigger != "collaboration_round"
        && (existing.metadata.trigger.as_deref() != Some("default") || input.trigger == "default")
    {
        return Ok((
            Assignment {
                id: existing.comment.id.clone(),
                created: false,
            },
            schema,
        ));
    }

    // The target's name is captured when writing the event. A matching
    // immutable event keeps the name from its original assignment.
    let recipient = if resolved_user.is_none() && input.member_type == "human" {
        match input.member_id.parse::<i32>() {
            Ok(id) => super::active_assignee(tx, id).await?,
            Err(_) => None,
        }
    } else {
        None
    };
    let target_name = resolved_user
        .or(recipient.as_ref())
        .map_or(input.name, |user| user.user_name.as_str());
    let schema = match schema {
        Some(schema) => schema,
        None => Arc::new(LoopNodeSchema::load(tx).await?),
    };
    let mut cancellations = Vec::new();
    if (input.member_type == "human" || input.trigger == "collaboration_round") && step.is_empty() {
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
                let cancelled = Utc::now();
                receipt.insert(
                    "updatedAt".into(),
                    json!(cancelled.to_rfc3339_opts(chrono::SecondsFormat::Micros, false)),
                );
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
    let mut rows = Vec::with_capacity(cancellations.len() + 1);
    for cancellation in cancellations {
        let cancellation_id = store::id();
        rows.push(comment_fields(scope, &cancellation_id, &cancellation));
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
    // Flush superseded assignments and their replacement in journal order.
    rows.push(comment_fields(scope, &id, &event));
    schema.insert_many(tx, rows).await?;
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
            "updatedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros,false),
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

fn comment_fields(scope: &Scope<'_>, id: &str, metadata: &Value) -> BTreeMap<&'static str, String> {
    BTreeMap::from([
        ("id", quote_sql_literal(id)),
        ("resource_type", "'comment'".into()),
        ("cloud_project_id", quote_sql_literal(scope.project)),
        ("loop_item_id", quote_sql_literal(scope.issue)),
        ("created_by_user_id", scope.actor.to_string()),
        ("updated_by_user_id", scope.actor.to_string()),
        ("status", "'active'".into()),
        ("metadata", json_literal(metadata)),
    ])
}

/// Return the last indexed recipient from the same ordered event snapshot.
/// The marker row is not an assignment, even on schemas with sentinel references.
pub(super) async fn refresh_index(
    tx: &mut brz_mysql::MysqlTransactionService,
    schema: &LoopNodeSchema,
    issue_id: &str,
) -> MysqlResult<Option<(&'static str, String)>> {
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
    // Markers have no target comment. Let LoopNodeSchema supply NULL on
    // foreign-key schemas and the required sentinel on legacy schemas.
    let mut rows = vec![BTreeMap::from([
        (
            "id",
            quote_sql_literal(&index_id("assignment-index", issue_id)),
        ),
        ("resource_type", "'assignment_index'".into()),
        ("parent_id", parent_id.clone()),
        ("version", "2".into()),
    ])];
    let active = active_events(&comments);
    let latest = active.last().and_then(|event| {
        let target = event.metadata;
        Some((
            member_type_key(target.target_type.as_deref()),
            target.target_id.clone()?,
        ))
    });
    for (position, event) in active.into_iter().enumerate() {
        rows.push(BTreeMap::from([
            (
                "id",
                quote_sql_literal(&index_id("active-assignment", &event.comment.id)),
            ),
            ("resource_type", "'assignment_index'".into()),
            ("parent_id", parent_id.clone()),
            ("loop_item_id", quote_sql_literal(&event.comment.id)),
            ("version", "2".into()),
            ("sort_order", position.to_string()),
        ]));
    }
    drop(comments);
    schema.insert_many(tx, rows).await?;
    Ok(latest)
}

/// The round already admitted agents and sent human notices. Only replace
/// root assignments here, leaving workflow-step assignments untouched.
pub(crate) async fn record_round_owner(
    tx: &mut brz_mysql::MysqlTransactionService,
    issue: &store::Node,
    actor: i32,
    member_type: &str,
    member_id: &str,
    name: &str,
) -> MysqlResult<()> {
    let scope = Scope {
        project: &issue.cloud_project_id,
        issue: &issue.id,
        actor,
    };
    let input = NewAssignment {
        member_type,
        member_id,
        name,
        workflow_step: "",
        notify: false,
        trigger: "collaboration_round",
        repeat: Repeat::Reuse,
    };
    record(tx, &scope, &input, None).await?;
    Ok(())
}
