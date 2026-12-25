// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;

use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;
use wegent_project_coordination::cloud_projects::{members, project_permission_statement};
use wegent_project_coordination::loop_tasks::{
    loop_columns::TASK_ITEM_COLUMNS, loop_repository::TaskItemFullRow,
};
use wegent_project_coordination::{project_issues::NEXT_ISSUE_NUMBER_SQL, project_store};

use super::input::Input;
use crate::issue_write_schema::{LoopNodeSchema, json_literal};

pub(super) async fn project_priority_on(
    query: &mut impl MysqlExecutor,
    project_id: i64,
    user_id: i32,
) -> MysqlResult<Option<i64>> {
    let Some(row): Option<MysqlRow> = query
        .fetch_optional(project_permission_statement(user_id, project_id), ())
        .await?
    else {
        return Ok(None);
    };
    let workspace_id = row.get("workspace_id")?;
    if let Some(workspace) = members::workspace_kind_on(query, workspace_id).await?
        && workspace.kind == "CollaborationWorkspace"
        && workspace.is_active
        && workspace.user_id != user_id
    {
        members::approved_membership_on(query, "Workspace", workspace.id, user_id).await?;
    }
    members::approved_membership_on(query, "CloudProject", project_id, user_id).await?;
    row.get_required("priority").map(Some)
}

#[derive(FromMysqlRow)]
pub(super) struct LockedProject {
    #[mysql(rename = "loop_items_id")]
    pub(super) id: String,
    #[mysql(rename = "loop_items_metadata")]
    pub(super) metadata: Option<Json<Value>>,
    #[mysql(rename = "loop_items_project_key")]
    pub(super) key: String,
    #[mysql(rename = "loop_items_next_item_number")]
    pub(super) next_item_number: i64,
    #[mysql(rename = "loop_items_version")]
    pub(super) version: i64,
    #[mysql(rename = "loop_items_name")]
    pub(super) name: String,
}

pub(super) async fn lock_project(
    tx: &mut impl MysqlTransaction,
    project_id: i64,
) -> MysqlResult<LockedProject> {
    tx.fetch_one(
        format!(
            "SELECT id AS loop_items_id, metadata AS loop_items_metadata,
                    COALESCE(project_key, '') AS loop_items_project_key,
                    {NEXT_ISSUE_NUMBER_SQL} AS loop_items_next_item_number,
                    version AS loop_items_version, COALESCE(name, '') AS loop_items_name FROM loop_items
             WHERE loop_items.id = '{project_id}' AND loop_items.resource_type = 'project' FOR UPDATE"
        ),
        (),
    )
    .await
}

#[derive(FromMysqlRow)]
pub(super) struct Parent {
    #[mysql(rename = "loop_items_cloud_project_id")]
    pub(super) project_id: String,
    #[mysql(rename = "loop_items_metadata")]
    pub(super) metadata: Option<Json<Value>>,
    #[mysql(rename = "loop_items_deleted_at")]
    pub(super) deleted_at: Option<NaiveDateTime>,
}

pub(super) async fn parent(
    tx: &mut impl MysqlTransaction,
    id: &str,
) -> MysqlResult<Option<Parent>> {
    tx.fetch_optional(
        format!(
            "SELECT cloud_project_id AS loop_items_cloud_project_id, metadata AS loop_items_metadata, deleted_at AS loop_items_deleted_at FROM loop_items WHERE loop_items.id = {} \
             AND loop_items.resource_type IN ('task')",
            literal(id)
        ),
        (),
    )
    .await
}

pub(super) async fn existing_issue(
    tx: &mut impl MysqlTransaction,
    project_id: i64,
    user_id: i32,
    request_id: &str,
) -> MysqlResult<Option<(TaskItemFullRow, Option<NaiveDateTime>)>> {
    let row: Option<MysqlRow> = tx
        .fetch_optional(
            format!(
                "SELECT {TASK_ITEM_COLUMNS}, deleted_at FROM loop_items WHERE cloud_project_id = ? \
         AND created_by_user_id = ? AND resource_type = 'task' \
         AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.creation_request_id')) = ? LIMIT 1 FOR UPDATE"
            ),
            (project_id.to_string(), user_id, request_id),
        )
        .await?;
    row.map(|row| {
        let deleted = row.get("deleted_at")?;
        Ok((TaskItemFullRow::from_mysql_row(row)?, deleted))
    })
    .transpose()
}

pub(super) async fn insert_issue(
    tx: &mut impl MysqlTransaction,
    schema: &LoopNodeSchema,
    project: &LockedProject,
    issue: &NewIssue<'_>,
    input: &Input,
) -> MysqlResult<()> {
    let mut fields = BTreeMap::from([
        ("id", literal(&issue.id)),
        ("resource_type", "'task'".to_owned()),
        ("cloud_project_id", literal(&project.id)),
        ("sequence_number", project.next_item_number.to_string()),
        ("created_by_user_id", issue.actor.to_string()),
        (
            "assignee_user_id",
            if input.is_local_human_assignment() {
                issue.assignee.to_string()
            } else {
                schema.unset("assignee_user_id", "0").into()
            },
        ),
        ("title", literal(&input.title)),
        ("description", literal(&input.description)),
        ("priority", literal(input.priority.as_str())),
        ("status", literal(issue.status)),
        ("metadata", json_literal(&issue.metadata)),
    ]);
    for (field, value) in [
        ("parent_id", input.parent_id.as_deref()),
        ("start_at", input.start_at.as_deref()),
        ("due_at", input.due_at.as_deref()),
    ] {
        if let Some(value) = value {
            fields.insert(field, literal(value));
        }
    }
    if issue.status == "completed" {
        fields.insert(
            "completed_at",
            literal(&Utc::now().format("%Y-%m-%d %H:%M:%S%.f").to_string()),
        );
    }
    schema.insert(tx, fields).await
}

pub(super) struct NewIssue<'a> {
    pub(super) id: String,
    pub(super) actor: i32,
    pub(super) assignee: i32,
    pub(super) status: &'a str,
    pub(super) metadata: Value,
}

pub(super) async fn record_assignment(
    tx: &mut impl MysqlTransaction,
    schema: &LoopNodeSchema,
    project_id: &str,
    issue: &NewIssue<'_>,
    assignee_name: &str,
    notify: bool,
    trigger: &str,
) -> MysqlResult<(String, TaskItemFullRow)> {
    let item = tx
        .fetch_one(
            format!(
                "SELECT {TASK_ITEM_COLUMNS} FROM loop_items \
                 WHERE loop_items.id = {} AND loop_items.resource_type IN ('task') FOR UPDATE",
                literal(&issue.id)
            ),
            (),
        )
        .await?;
    let id = insert_assignment(
        tx,
        schema,
        project_id,
        issue,
        assignee_name,
        notify,
        trigger,
    )
    .await?;
    Ok((id, item))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn insert_assignment(
    tx: &mut impl MysqlTransaction,
    schema: &LoopNodeSchema,
    project_id: &str,
    issue: &NewIssue<'_>,
    assignee_name: &str,
    notify: bool,
    trigger: &str,
) -> MysqlResult<String> {
    let id = project_store::id();
    let rows = first_assignment_rows(
        project_id,
        &issue.id,
        issue.actor,
        issue.assignee,
        assignee_name,
        &id,
        notify,
        trigger,
    );
    schema.insert_many(tx, rows).await?;
    Ok(id)
}

/// Build the first assignment and its active index in the same transaction as
/// the Issue. A fresh Issue has no existing receipt or superseded assignees.
#[allow(clippy::too_many_arguments)]
pub(in crate::cloud_projects) fn first_assignment_rows(
    project_id: &str,
    issue_id: &str,
    actor: i32,
    assignee: i32,
    assignee_name: &str,
    id: &str,
    notify: bool,
    trigger: &str,
) -> Vec<BTreeMap<&'static str, String>> {
    let mut event = json!({
        "event_type": "assignment",
        "action": "assign",
        "target_type": "human",
        "target_id": assignee.to_string(),
        "target_name": assignee_name,
        "workflow_step": "",
        "notify": notify,
        "trigger": trigger,
        "receipt_tracking": true,
    });
    if notify {
        let now = Utc::now();
        event["dispatch_receipt"] = json!({
            "projectId": project_id,
            "issueId": issue_id,
            "humanAssignmentId": wegent_project_coordination::loop_tasks::human_task_binding::direct_human_assignment_id(issue_id, id),
            "ownerUserId": assignee,
            "state": "queued",
            "reasonCode": "awaiting_device_ack",
            "runtimeTaskId": null,
            "deliveryId": null,
            "updatedAt": wegent_python_compat::py_json::utc_isoformat(now),
        });
    }
    let mut rows = vec![BTreeMap::from([
        ("id", literal(id)),
        ("resource_type", "'comment'".to_owned()),
        ("cloud_project_id", literal(project_id)),
        ("loop_item_id", literal(issue_id)),
        ("created_by_user_id", actor.to_string()),
        ("updated_by_user_id", actor.to_string()),
        ("status", "'active'".to_owned()),
        ("metadata", json_literal(&event)),
    ])];
    for (namespace, key, assignment_id) in [
        ("assignment-index", issue_id, None),
        ("active-assignment", id, Some(id)),
    ] {
        let index_id = format!("{:x}", Sha256::digest(format!("{namespace}:{key}")));
        let mut fields = BTreeMap::from([
            ("id", literal(&index_id)),
            ("resource_type", "'assignment_index'".to_owned()),
            ("parent_id", literal(issue_id)),
        ]);
        if let Some(assignment_id) = assignment_id {
            fields.insert("loop_item_id", literal(assignment_id));
        }
        rows.push(fields);
    }

    rows
}

pub(super) fn is_deleted(value: Option<NaiveDateTime>) -> bool {
    value.is_some_and(|value| value.and_utc().timestamp() > 1)
}
