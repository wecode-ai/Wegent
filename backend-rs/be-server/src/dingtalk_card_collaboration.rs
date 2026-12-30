// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Legacy task membership granted by a verified DingTalk group card.

use brz_mysql::{Json, MysqlError, MysqlTransactionService};
use serde_json::{Value, json};
use wegent_access::task_membership::member_access_statement;
use wegent_backend_persistence::request_sql::{RequestSql, RouteKey};
use wegent_backend_persistence::sql_support::StatementArg;
use wegent_channel_streaming::dingtalk_card_identity::AuthorizedCardAccount;
use wegent_python_compat::json_compat::python_truthy;
use wegent_task_store::projection::task_column;
use wegent_task_store::task_store_edit::task_for_update_statement;
use wegent_task_store::task_store_tables::TableTemplates;

const MEMBER_FOR_UPDATE: &str = "SELECT id, status, copied_resource_id FROM resource_members \
    WHERE resource_type = 'Task' AND resource_id = ? AND entity_type = 'user' \
    AND entity_id = ? LIMIT 1 FOR UPDATE";
const INSERT_MEMBER: &str = "INSERT INTO resource_members \
    (resource_type, resource_id, entity_type, entity_id, user_id, `role`, status, \
    invited_by_user_id, share_link_id, reviewed_by_user_id, copied_resource_id, \
    requested_at, created_at, updated_at) \
    VALUES ('Task', ?, 'user', ?, ?, 'Maintainer', 'approved', ?, 0, 0, 0, ?, ?, ?)";
const APPROVE_PENDING_MEMBER: &str = "UPDATE resource_members SET status = 'approved', \
    invited_by_user_id = ?, requested_at = ?, updated_at = ?, `role` = 'Maintainer', \
    reviewed_by_user_id = 0, reviewed_at = '1970-01-01 00:00:00' \
    WHERE id = ? AND status = 'pending' AND copied_resource_id = 0";

/// The owner ID is used for subtask storage while the verified collaborator
/// remains the sender and inviter remains the card issuer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CardTaskMembership {
    pub task_id: i64,
    pub owner_user_id: i64,
    pub joined: bool,
}

#[derive(Debug)]
pub enum CardCollaborationError {
    TaskUnavailable,
    GroupRequired,
    MemberRemoved,
    SeparateCopy,
    InvalidTaskState,
    Storage(MysqlError),
}

impl From<MysqlError> for CardCollaborationError {
    fn from(error: MysqlError) -> Self {
        Self::Storage(error)
    }
}

impl std::fmt::Display for CardCollaborationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        use CardCollaborationError::*;
        formatter.write_str(match self {
            TaskUnavailable => "原卡片对应的任务已不可用或原发言人已无访问权限",
            GroupRequired => "仅原钉钉群内的任务卡片支持自动加入协作",
            MemberRemoved => "你已被移出此任务，请联系任务发起者重新邀请",
            SeparateCopy => "请通过 Wegent 任务邀请加入原任务",
            InvalidTaskState => "原任务已不可用",
            Storage(_) => "Failed to update DingTalk card task membership",
        })
    }
}

impl std::error::Error for CardCollaborationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Storage(error) => Some(error),
            _ => None,
        }
    }
}

/// Lock and authorize the original task and grant at most the source group
/// membership. Call within the user-turn transaction. Propagate an error and
/// roll back the transaction before reporting a failure to DingTalk.
pub async fn join_card_task_on(
    transaction: &mut MysqlTransactionService,
    tables: TableTemplates,
    actor: &AuthorizedCardAccount<'_>,
) -> Result<CardTaskMembership, CardCollaborationError> {
    let mut task = lock_card_task_on(transaction, tables.tasks, actor).await?;
    join_locked_card_task_on(transaction, tables.tasks, actor, &mut task).await
}

pub(crate) struct LockedCardTask {
    pub task_id: i64,
    pub owner_user_id: i64,
    pub client_origin: String,
    pub document: Value,
}

pub(crate) async fn lock_card_task_on(
    transaction: &mut MysqlTransactionService,
    tasks_table: &str,
    actor: &AuthorizedCardAccount<'_>,
) -> Result<LockedCardTask, CardCollaborationError> {
    use CardCollaborationError::*;
    let task_id = actor
        .legacy_task_id()
        .filter(|id| *id > 0)
        .ok_or(TaskUnavailable)?;
    let route = RouteKey::Task(task_id as u64);
    let task = transaction
        .fetch_optional_row(
            route,
            &task_for_update_statement(tasks_table),
            vec![StatementArg::Int(task_id)],
        )
        .await?
        .ok_or(TaskUnavailable)?;
    if task_column::<String>(&task, "kind").as_deref() != Some("Task")
        || !matches!(task_column::<i64>(&task, "is_active"), Some(1 | 2))
    {
        return Err(TaskUnavailable);
    }
    let owner_user_id = task_column::<i64>(&task, "user_id").ok_or(InvalidTaskState)?;
    let issuer_user_id = actor.issuer_user_id();
    if issuer_user_id != owner_user_id
        && !issuer_is_member(transaction, task_id, issuer_user_id).await?
    {
        return Err(TaskUnavailable);
    }
    let Json(document) = task_column::<Json<Value>>(&task, "json").ok_or(InvalidTaskState)?;
    let client_origin = task_column::<String>(&task, "client_origin").ok_or(InvalidTaskState)?;
    Ok(LockedCardTask {
        task_id,
        owner_user_id,
        client_origin,
        document,
    })
}

pub(crate) async fn join_locked_card_task_on(
    transaction: &mut MysqlTransactionService,
    tasks_table: &str,
    actor: &AuthorizedCardAccount<'_>,
    task: &mut LockedCardTask,
) -> Result<CardTaskMembership, CardCollaborationError> {
    let task_id = task.task_id;
    let owner_user_id = task.owner_user_id;
    let issuer_user_id = actor.issuer_user_id();
    let mut result = CardTaskMembership {
        task_id,
        owner_user_id,
        joined: false,
    };
    if actor.user_id() == owner_user_id || actor.user_id() == issuer_user_id {
        return Ok(result);
    }
    let member = existing_member(transaction, task_id, actor.user_id()).await?;
    let admission = decide_membership(member.as_ref(), actor.can_join_bound_group())?;
    if matches!(admission, Admission::Existing) {
        return Ok(result);
    }
    let now = chrono::Utc::now().naive_utc();
    convert_group(transaction, tasks_table, task_id, &mut task.document, now).await?;
    write_member(
        transaction,
        task_id,
        actor.user_id(),
        issuer_user_id,
        admission,
        now,
    )
    .await?;
    result.joined = true;
    Ok(result)
}

pub(crate) async fn still_has_access(
    transaction: &mut MysqlTransactionService,
    task: &LockedCardTask,
    actor: &AuthorizedCardAccount<'_>,
) -> Result<bool, MysqlError> {
    Ok(task.owner_user_id == actor.user_id()
        || issuer_is_member(transaction, task.task_id, actor.user_id()).await?)
}

async fn issuer_is_member(
    transaction: &mut MysqlTransactionService,
    task_id: i64,
    issuer_user_id: i64,
) -> Result<bool, MysqlError> {
    let statement = format!("{} FOR UPDATE", member_access_statement());
    let row = transaction
        .fetch_optional_row(
            RouteKey::None,
            &statement,
            member_arguments(task_id, issuer_user_id),
        )
        .await?;
    Ok(row.is_some())
}

struct Member {
    id: i64,
    status: String,
    copied_resource_id: i64,
}

async fn existing_member(
    transaction: &mut MysqlTransactionService,
    task_id: i64,
    user_id: i64,
) -> Result<Option<Member>, MysqlError> {
    let row = transaction
        .fetch_optional_row(
            RouteKey::None,
            MEMBER_FOR_UPDATE,
            member_arguments(task_id, user_id),
        )
        .await?;
    row.map(|row| {
        Ok(Member {
            id: row.get_required("id")?,
            status: row.get_required("status")?,
            copied_resource_id: row.get_required("copied_resource_id")?,
        })
    })
    .transpose()
}

fn member_arguments(task_id: i64, user_id: i64) -> Vec<StatementArg> {
    vec![
        StatementArg::Int(task_id),
        StatementArg::Str(user_id.to_string()),
    ]
}

enum Admission {
    Existing,
    Insert,
    Approve(i64),
}

fn decide_membership(
    member: Option<&Member>,
    bound_group: bool,
) -> Result<Admission, CardCollaborationError> {
    use CardCollaborationError::*;
    if member.is_some_and(|member| {
        member.copied_resource_id == 0 && member.status.eq_ignore_ascii_case("approved")
    }) {
        return Ok(Admission::Existing);
    }
    if !bound_group {
        return Err(GroupRequired);
    }
    match member {
        Some(member) if member.status.eq_ignore_ascii_case("rejected") => Err(MemberRemoved),
        Some(member) if member.copied_resource_id != 0 => Err(SeparateCopy),
        Some(member) if member.status.eq_ignore_ascii_case("pending") => {
            Ok(Admission::Approve(member.id))
        }
        Some(_) => Err(InvalidTaskState),
        None => Ok(Admission::Insert),
    }
}

async fn convert_group(
    transaction: &mut MysqlTransactionService,
    table: &str,
    task_id: i64,
    document: &mut Value,
    now: chrono::NaiveDateTime,
) -> Result<(), CardCollaborationError> {
    let document_object = document
        .as_object_mut()
        .ok_or(CardCollaborationError::InvalidTaskState)?;
    let spec = document_object.entry("spec").or_insert_with(|| json!({}));
    let spec = spec
        .as_object_mut()
        .ok_or(CardCollaborationError::InvalidTaskState)?;
    if spec.get("is_group_chat").is_some_and(python_truthy) {
        return Ok(());
    }
    spec.insert("is_group_chat".into(), Value::Bool(true));
    let result = transaction
        .execute_statement(
            RouteKey::Task(task_id as u64),
            &format!(
                "UPDATE `{table}` SET json = ?, is_group_chat = true, updated_at = ? WHERE id = ?"
            ),
            vec![
                StatementArg::Str(document.to_string()),
                StatementArg::DateTime(now),
                StatementArg::Int(task_id),
            ],
        )
        .await?;
    if result.rows_affected != 1 {
        return Err(CardCollaborationError::InvalidTaskState);
    }
    Ok(())
}

async fn write_member(
    transaction: &mut MysqlTransactionService,
    task_id: i64,
    user_id: i64,
    issuer_user_id: i64,
    admission: Admission,
    now: chrono::NaiveDateTime,
) -> Result<(), CardCollaborationError> {
    use StatementArg::{DateTime, Int, Str};
    let (statement, arguments) = match admission {
        Admission::Existing => return Ok(()),
        Admission::Insert => (
            INSERT_MEMBER,
            vec![
                Int(task_id),
                Str(user_id.to_string()),
                Int(user_id),
                Int(issuer_user_id),
                DateTime(now),
                DateTime(now),
                DateTime(now),
            ],
        ),
        Admission::Approve(member_id) => (
            APPROVE_PENDING_MEMBER,
            vec![
                Int(issuer_user_id),
                DateTime(now),
                DateTime(now),
                Int(member_id),
            ],
        ),
    };
    let result = transaction
        .execute_statement(RouteKey::None, statement, arguments)
        .await?;
    if result.rows_affected != 1 {
        return Err(CardCollaborationError::InvalidTaskState);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
