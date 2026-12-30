// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task attachment metadata reads. The task store resolves the physical
//! subtask table, including any migrated task, before the context query.
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;

/// A `tasks` row restricted to the ownership columns
/// (`TaskStore.get_by_id`).
#[derive(Debug, FromMysqlRow)]
pub struct TaskRow {
    #[mysql(rename = "user_id")]
    pub user_id: i32,
}

/// `task_store.get_by_id`: the full projection of the task id.
pub async fn get_task_by_id(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store.get_task(task_id).await?;
    row.map(TaskRow::from_mysql_row).transpose()
}

/// The inline approved-membership query from the endpoint: the full
/// `resource_members` labeled projection with scalar filters inlined as
/// literals (only `id` is decoded; `first()` semantics).
pub async fn is_task_member<M>(mysql: &M, task_id: i64, user_id: i64) -> MysqlResult<bool>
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

/// Only the metadata used by the task attachment list.
#[derive(Debug, FromMysqlRow)]
pub struct ContextRow {
    pub id: i64,
    pub subtask_id: i64,
    pub name: String,
    pub status: String,
    pub error_message: String,
    pub text_length: i32,
    pub type_data: Option<Json<OpaqueJson>>,
    pub created_at: Option<NaiveDateTime>,
}

pub async fn get_attachments_by_task<M: Mysql>(
    mysql: &M,
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
) -> MysqlResult<Vec<ContextRow>> {
    let table = task_store.message_edit_tables(task_id).await?.subtasks;
    // Start with this task's subtask IDs. A context-first plan can sort ready
    // attachments across all tasks before checking which ones belong here.
    let statement = format!(
        "SELECT c.id, c.subtask_id, c.name, c.status, c.error_message, c.text_length, \
         c.type_data, c.created_at FROM {table} AS s \
         STRAIGHT_JOIN subtask_contexts AS c ON c.subtask_id = s.id \
         WHERE s.task_id = ? AND c.context_type = 'attachment' AND c.status = 'ready' \
         ORDER BY c.created_at"
    );
    mysql.fetch_all(statement, (task_id,)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    use crate::task_store::{DefaultTaskStore, TableTemplates};

    #[tokio::test]
    async fn empty_attachment_list_uses_one_metadata_read_on_the_resolved_table() {
        let db = MysqlRows::start_results(|_| (vec![("id", Value::I64(0))], Vec::new())).await;
        let store = DefaultTaskStore::new(db.mysql.clone()).with_migrated_tables(TableTemplates {
            tasks: "migrated_tasks",
            subtasks: "migrated_subtasks",
        });
        let rows = get_attachments_by_task(&db.mysql, &store, 42)
            .await
            .unwrap();

        assert!(rows.is_empty());
        let reads = db.queries();
        assert_eq!(reads.len(), 1);
        let request = db
            .requests()
            .into_iter()
            .find(|request| request.sql == reads[0])
            .unwrap();
        assert_eq!(request.first_integer, Some(42));
        assert_eq!(request.args, 1);
        assert!(request.sql.contains(
            "FROM migrated_subtasks AS s STRAIGHT_JOIN subtask_contexts AS c ON c.subtask_id = s.id"
        ));
        assert!(request.sql.contains("WHERE s.task_id = ?"));
        for payload in [
            "binary_data",
            "image_base64",
            "extracted_text",
            "prompt",
            "result",
        ] {
            assert!(!request.sql.contains(payload), "unexpected {payload} read");
        }
    }
}
