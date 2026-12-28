// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Attachment access through task ownership, membership and knowledge grants.

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult, MysqlRow};
pub use wegent_attachment_store::context::{
    AttachmentMetadata, CONTEXT_BY_ID_QUERY, CONTEXT_STATUS_READY, CONTEXT_TYPE_ATTACHMENT,
    MediaUploadReference, SubtaskContextRow, VideoMetadata, get_context_optional,
    get_context_optional_with_user, is_image_context, is_video_context, python_media_scalar,
};

/// `find_accessible_attachment_context` (`app/services/media/attachment_access.py`):
/// the ready attachment row visible to the user, without leaking its
/// existence. A member of the task that owns the attachment sees it too.
pub async fn find_accessible_attachment_context<M>(
    mysql: &M,
    task_store: &dyn crate::task_store::TaskStore,
    context_id: i64,
    user_id: i64,
) -> MysqlResult<Option<SubtaskContextRow>>
where
    M: Mysql,
{
    let context: Option<SubtaskContextRow> = mysql
        .fetch_optional(
            "SELECT subtask_contexts.id AS subtask_contexts_id, \
             subtask_contexts.subtask_id AS subtask_contexts_subtask_id, \
             subtask_contexts.user_id AS subtask_contexts_user_id, \
             subtask_contexts.context_type AS subtask_contexts_context_type, \
             subtask_contexts.name AS subtask_contexts_name, \
             subtask_contexts.status AS subtask_contexts_status, \
             subtask_contexts.error_message AS subtask_contexts_error_message, \
             subtask_contexts.binary_data AS subtask_contexts_binary_data, \
             subtask_contexts.image_base64 AS subtask_contexts_image_base64, \
             subtask_contexts.extracted_text AS subtask_contexts_extracted_text, \
             subtask_contexts.text_length AS subtask_contexts_text_length, \
             subtask_contexts.type_data AS subtask_contexts_type_data, \
             subtask_contexts.created_at AS subtask_contexts_created_at, \
             subtask_contexts.updated_at AS subtask_contexts_updated_at \
             FROM subtask_contexts \
             WHERE subtask_contexts.id = ? \
             AND subtask_contexts.context_type = ? \
             AND subtask_contexts.status = ? \
             LIMIT 1",
            (context_id, CONTEXT_TYPE_ATTACHMENT, CONTEXT_STATUS_READY),
        )
        .await?;
    let Some(context) = context else {
        return Ok(None);
    };
    if context.user_id as i64 == user_id {
        return Ok(Some(context));
    }
    if context.subtask_id <= 0 {
        return Ok(None);
    }
    let Some(subtask) = get_subtask_by_id(task_store, context.subtask_id).await? else {
        return Ok(None);
    };
    if is_task_member(mysql, subtask.task_id, user_id as i32).await? {
        Ok(Some(context))
    } else {
        Ok(None)
    }
}

/// A `subtasks`/`subtasks_{:04}` row restricted to the linkage columns
/// (`SubtaskStore.get_by_id`/`list_by_user` projections).
#[derive(Debug, FromMysqlRow)]
pub struct SubtaskRow {
    #[allow(
        dead_code,
        reason = "selected to match the source projection; the store compares ids before decoding"
    )]
    pub id: i64,
    #[allow(dead_code)]
    pub user_id: i32,
    pub task_id: i64,
}

/// `subtask_store.get_by_id`: the configured repository resolves the table
/// from the subtask id. The public policy performs one base-table read; the
/// private migration policy retains the fallback probe for moved rows.
pub async fn get_subtask_by_id(
    task_store: &dyn crate::task_store::TaskStore,
    subtask_id: i64,
) -> MysqlResult<Option<SubtaskRow>> {
    let row = task_store.get_subtask_ref(subtask_id).await?;
    row.map(SubtaskRow::from_mysql_row).transpose()
}

/// `subtask_store.list_by_user` (limit 1): the public policy reads the base
/// table; the private migration policy additionally checks the owner's shard
/// and merges by descending id.
pub async fn get_latest_subtask_by_user(
    task_store: &dyn crate::task_store::TaskStore,
    user_id: i32,
) -> MysqlResult<Option<SubtaskRow>> {
    let row = task_store.get_latest_subtask_ref_for_user(user_id).await?;
    row.map(SubtaskRow::from_mysql_row).transpose()
}

/// A `tasks`/`tasks_{:04}` row restricted to the ownership columns
/// (`TaskStore.get_by_id`).
#[derive(Debug, FromMysqlRow)]
pub struct TaskRow {
    #[allow(dead_code)]
    pub id: i64,
    pub user_id: i32,
    pub kind: String,
}

/// `task_store.get_by_id`: the configured routed table. The public policy
/// performs one base-table read; the private migration policy keeps the
/// fallback probe for a shard miss.
pub async fn get_task_by_id(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store.get_task_ref(task_id).await?;
    row.map(TaskRow::from_mysql_row).transpose()
}

/// `resource_members` approved-membership probe (`_check_task_access`).
///
/// The source issues `db.query(ResourceMember).filter(...).first()`, so the
/// statement selects the full mapped projection in mapper order and filters
/// only on the five source predicates. `copied_resource_id` is not part of
/// this query: an approved member of a shared task copy still matches the
/// source's ownership check.
pub async fn is_task_member<M>(mysql: &M, task_id: i64, user_id: i32) -> MysqlResult<bool>
where
    M: Mysql,
{
    let member: Option<MysqlRow> = mysql
        .fetch_optional(
            "SELECT resource_members.id AS resource_members_id, \
             resource_members.resource_type AS resource_members_resource_type, \
             resource_members.resource_id AS resource_members_resource_id, \
             resource_members.entity_type AS resource_members_entity_type, \
             resource_members.entity_id AS resource_members_entity_id, \
             resource_members.entity_display_name AS resource_members_entity_display_name, \
             resource_members.user_id AS resource_members_user_id, \
             resource_members.`role` AS resource_members_role, \
             resource_members.status AS resource_members_status, \
             resource_members.invited_by_user_id AS resource_members_invited_by_user_id, \
             resource_members.share_link_id AS resource_members_share_link_id, \
             resource_members.reviewed_by_user_id AS resource_members_reviewed_by_user_id, \
             resource_members.reviewed_at AS resource_members_reviewed_at, \
             resource_members.copied_resource_id AS resource_members_copied_resource_id, \
             resource_members.requested_at AS resource_members_requested_at, \
             resource_members.created_at AS resource_members_created_at, \
             resource_members.updated_at AS resource_members_updated_at \
             FROM resource_members \
             WHERE resource_members.resource_type = 'Task' \
             AND resource_members.resource_id = ? \
             AND resource_members.entity_type = 'user' \
             AND resource_members.entity_id = ? \
             AND resource_members.status = 'approved' \
             LIMIT 1",
            (task_id, user_id.to_string()),
        )
        .await?;
    Ok(member.is_some())
}

/// `_ensure_attachment_access`: uploader, task owner/member through the
/// subtask linkage, knowledge-base ACL, or the owner-fallback subtask probe.
pub(crate) async fn ensure_attachment_access(
    task_store: &dyn crate::task_store::TaskStore,
    mysql: &brz_mysql::MysqlService,
    knowledge_access: &dyn crate::KnowledgeAttachmentAccess,
    context: &SubtaskContextRow,
    user_id: i32,
) -> MysqlResult<bool> {
    // 1. Uploader.
    if context.user_id == user_id {
        return Ok(true);
    }

    let mut task_id: Option<i64> = None;
    if context.subtask_id > 0 {
        // 2. Linked attachment: find the task via the subtask.
        if let Some(subtask) = get_subtask_by_id(task_store, context.subtask_id).await? {
            task_id = Some(subtask.task_id);
        }
    } else {
        // 3. Unlinked: knowledge-base ACL first (hard verdicts), then the
        // executor-uploaded legacy fallback through the owner's subtask.
        match knowledge_access
            .check_attachment(context.id, user_id)
            .await?
        {
            Some(access) => return Ok(access),
            None => {
                if let Some(subtask) =
                    get_latest_subtask_by_user(task_store, context.user_id).await?
                {
                    task_id = Some(subtask.task_id);
                }
            }
        }
    }

    if let Some(task_id) = task_id {
        return check_task_access(task_store, mysql, task_id, user_id).await;
    }
    Ok(false)
}

/// `_check_task_access`: task owner or approved task member.
async fn check_task_access(
    task_store: &dyn crate::task_store::TaskStore,
    mysql: &brz_mysql::MysqlService,
    task_id: i64,
    user_id: i32,
) -> MysqlResult<bool> {
    if let Some(task) = get_task_by_id(task_store, task_id).await?
        && task.kind == "Task"
        && task.user_id == user_id
    {
        return Ok(true);
    }
    is_task_member(mysql, task_id, user_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `_check_task_access` issues `db.query(ResourceMember).filter(...).first()`:
    /// the full mapper projection and only the five source predicates. The
    /// replay matcher compares the normalized statement, so a narrowed
    /// projection or an extra `copied_resource_id` filter would diverge from
    /// the recorded source exchange.
    #[tokio::test]
    async fn membership_probe_renders_the_source_statement() {
        let capture = crate::sql_test_support::KindQueryCapture::default();
        let member = is_task_member(&capture, 327929343134391, 845)
            .await
            .expect("capture answers an empty result set");
        assert!(!member);
        let queries = capture.queries();
        assert_eq!(queries.len(), 1);
        let sql = &queries[0].sql;
        assert!(
            sql.starts_with("SELECT resource_members.id AS resource_members_id,"),
            "{sql}"
        );
        assert!(
            sql.contains(
                "resource_members.copied_resource_id AS resource_members_copied_resource_id"
            ),
            "the projection keeps the mapped column: {sql}"
        );
        assert_eq!(
            sql.split(" WHERE ").nth(1),
            Some(
                "resource_members.resource_type = 'Task' \
                 AND resource_members.resource_id = ? \
                 AND resource_members.entity_type = 'user' \
                 AND resource_members.entity_id = ? \
                 AND resource_members.status = 'approved' \
                 LIMIT 1"
            ),
            "{sql}"
        );
        assert_eq!(queries[0].args, 2);
        assert_eq!(queries[0].first_integer, Some(327929343134391));
    }
}
