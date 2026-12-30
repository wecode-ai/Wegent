//! SQL row loads for the task-detail endpoint.
//!
//! Every task and subtask statement lives in the task store, which owns the
//! physical table choice; this module decodes the rows it returns and keeps
//! the reads that carry no table choice.
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlRow};
use chrono::NaiveDateTime;
use serde_json::Value;

use brz_json::OpaqueJson;
use std::collections::HashMap;

/// A `tasks_{:04}` row selected with the full unqualified projection.
#[derive(Debug)]
pub struct TaskRow {
    pub id: i64,
    pub user_id: i64,
    pub json: Value,
    pub project_id: Option<i64>,
    pub client_origin: Option<String>,
}

fn decode_task_row(row: &MysqlRow) -> brz_mysql::MysqlResult<TaskRow> {
    Ok(TaskRow {
        id: row.get_required("id")?,
        user_id: row.get_required("user_id")?,
        json: row.get_required::<brz_mysql::Json<Value>>("json")?.0,
        project_id: row.get("project_id")?,
        client_origin: row.get("client_origin")?,
    })
}

/// `task_store.get_active_non_deleted_task` through the store, keeping the
/// source's `_is_json_deleted` filter over the decoded status.
pub async fn get_active_non_deleted_task(
    task_store: &dyn wegent_task_store::task_store::TaskStore,
    task_id: i64,
    client_origin: Option<&str>,
) -> brz_mysql::MysqlResult<Option<TaskRow>> {
    let row = task_store
        .get_active_task_by_id(task_id, client_origin)
        .await?;
    Ok(row
        .as_ref()
        .map(decode_task_row)
        .transpose()?
        .filter(|task| !json_status_is_delete(&task.json)))
}

// The ORM labels these projections with the physical table name.
fn decode_projection(row: &MysqlRow) -> brz_mysql::MysqlResult<TaskRow> {
    let index = |name| wegent_task_store::task_store::task_column_index(name).expect("task column");
    Ok(TaskRow {
        id: row.get_at(index("id"))?,
        user_id: row.get_at(index("user_id"))?,
        json: row.get_at::<Json<Value>>(index("json"))?.0,
        project_id: row.get_at(index("project_id"))?,
        client_origin: row.get_at(index("client_origin"))?,
    })
}

pub(crate) async fn active_detail(
    state: &crate::TaskViewsState,
    task_id: i64,
) -> brz_mysql::MysqlResult<Option<TaskRow>> {
    let tables = state.task_store.message_edit_tables(task_id).await?;
    let query = wegent_task_store::task_store::active_task_projection_statement(&tables.tasks)
        .replacen('?', &task_id.to_string(), 1);
    let row: Option<MysqlRow> = state.mysql.fetch_optional(query, ()).await?;
    row.as_ref().map(decode_projection).transpose()
}

pub(crate) async fn get_accessible_task_owner(
    state: &crate::TaskViewsState,
    task_id: i64,
) -> brz_mysql::MysqlResult<Option<i64>> {
    Ok(active_detail(state, task_id)
        .await?
        .map(|task| task.user_id))
}

/// The labeled task projection with an explicit owner for fork lineage.
pub(crate) fn task_owned_labeled_statement(tasks_table: &str) -> String {
    wegent_task_store::task_store_statements::task_by_id_owned_labeled_statement(tasks_table)
}

/// `task_store.get_by_id` with the owner filter, through the store.
pub(crate) async fn get_task_by_id_with_owner(
    state: &crate::TaskViewsState,
    task_id: i64,
    owner_user_id: i64,
) -> brz_mysql::MysqlResult<Option<TaskRow>> {
    let tables = state.task_store.message_edit_tables(task_id).await?;
    let query = task_owned_labeled_statement(&tables.tasks)
        .replacen('?', &task_id.to_string(), 1)
        .replacen('?', &owner_user_id.to_string(), 1);
    let row: Option<MysqlRow> = state.mysql.fetch_optional(query, ()).await?;
    row.as_ref().map(decode_projection).transpose()
}

/// `task_store.get_workspace_by_ref`, through the store.
pub async fn get_workspace_by_ref(
    task_store: &dyn wegent_task_store::task_store::TaskStore,
    owner_user_id: i64,
    name: &str,
    namespace: &str,
) -> brz_mysql::MysqlResult<Option<TaskRow>> {
    let row = task_store
        .workspace_for_edit(owner_user_id, name, namespace)
        .await?;
    row.as_ref().map(decode_projection).transpose()
}

/// `ShardedTaskStore._is_json_deleted`.
pub(crate) fn json_status_is_delete(payload: &Value) -> bool {
    wegent_resource_store::crd::json_status_is_delete(payload)
}

pub use wegent_access::task_membership::is_approved_member;

/// Task ids the viewer may read: owned by them or shared with them.
///
/// Conversation references expose the referenced task's title, so a task-detail
/// response must only carry the ones the viewer can actually open.
pub async fn accessible_task_ids<M>(
    mysql: &M,
    task_ids: &[i64],
    user_id: i64,
) -> brz_mysql::MysqlResult<Vec<i64>>
where
    M: brz_mysql::Mysql,
{
    if task_ids.is_empty() {
        return Ok(Vec::new());
    }
    #[derive(FromMysqlRow)]
    struct TaskIdRow {
        task_id: i64,
    }
    let ids = task_ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT DISTINCT tasks.id AS task_id \nFROM tasks \n\
         LEFT JOIN resource_members rm ON rm.resource_type = 'Task' \
         AND rm.resource_id = tasks.id AND rm.entity_type = 'user' \
         AND rm.entity_id = ? AND rm.status = 'approved' \
         AND rm.copied_resource_id = 0 \n\
         WHERE tasks.id IN ({ids}) AND tasks.kind = 'Task' AND tasks.is_active = 1 \n\
         AND (tasks.user_id = ? OR rm.id IS NOT NULL)"
    );
    let rows: Vec<TaskIdRow> = mysql
        .fetch_all(&sql, (user_id.to_string(), user_id))
        .await?;
    Ok(rows.into_iter().map(|row| row.task_id).collect())
}

/// One `list_by_task_ordered` listing, decoded: the subtasks and the contexts
/// the store attached on the path that resolved its own table.
pub struct SubtaskListing {
    pub subtasks: Vec<SubtaskRow>,
    pub contexts: Option<Vec<ContextRow>>,
}

/// `subtask_store.list_by_task_ordered` (message_id, created_at).
pub async fn list_subtasks_by_task(
    task_store: &dyn wegent_task_store::task_store::TaskStore,
    task_id: i64,
    owner_user_id: i64,
    ordered_in_sql: bool,
) -> brz_mysql::MysqlResult<SubtaskListing> {
    // Socket.IO can use the deployment's specialized join listing. The
    // default store restores order after reading the result rows.
    let listing = if ordered_in_sql {
        task_store
            .list_subtasks_by_task_ordered_in_sql(task_id, owner_user_id)
            .await?
    } else {
        task_store
            .list_subtasks_by_task_ordered(task_id, owner_user_id)
            .await?
    };
    Ok(SubtaskListing {
        subtasks: listing
            .rows
            .iter()
            .map(decode_subtask_row)
            .collect::<brz_mysql::MysqlResult<_>>()?,
        contexts: listing
            .contexts
            .map(|rows| {
                rows.into_iter()
                    .map(ContextRow::from_mysql_row)
                    .collect::<brz_mysql::MysqlResult<Vec<_>>>()
            })
            .transpose()?,
    })
}

/// Read only the suffix of a conversation on the route selected by the
/// caller's task access check.
pub async fn list_subtasks_after(
    mysql: &brz_mysql::MysqlService,
    route: wegent_backend_persistence::request_sql::RouteKey,
    store: &dyn wegent_task_store::task_store::TaskStore,
    task_id: i64,
    cursor: i64,
) -> brz_mysql::MysqlResult<Vec<SubtaskRow>> {
    use wegent_backend_persistence::{request_sql::RequestSql, sql_support::StatementArg};

    let base = wegent_task_store::task_store_statements::subtasks_by_task_statement(
        store.table_templates().subtasks,
    );
    let statement = format!("{base} AND message_id > ?");
    let mut handle = mysql;
    let rows = handle
        .fetch_all_rows(
            route,
            &statement,
            vec![StatementArg::Int(task_id), StatementArg::Int(cursor)],
        )
        .await?;
    let mut subtasks = rows
        .iter()
        .map(decode_subtask_row)
        .collect::<brz_mysql::MysqlResult<Vec<_>>>()?;
    subtasks.sort_unstable_by_key(|row| (row.message_id, row.created_at, row.id));
    Ok(subtasks)
}

pub async fn sender_names(
    mysql: &brz_mysql::MysqlService,
    ids: impl IntoIterator<Item = i64>,
) -> brz_mysql::MysqlResult<HashMap<i64, String>> {
    #[derive(FromMysqlRow)]
    struct SenderName {
        id: i64,
        user_name: String,
    }

    let ids = ids
        .into_iter()
        .filter(|id| *id > 0)
        .collect::<std::collections::HashSet<_>>();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let list = ids
        .into_iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let rows: Vec<SenderName> = mysql
        .fetch_all(
            format!("SELECT id, user_name FROM users WHERE id IN ({list})"),
            (),
        )
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| (row.id, row.user_name))
        .collect())
}

/// A `subtasks_{:04}` row.
#[derive(Debug)]
pub struct SubtaskRow {
    pub id: i64,
    pub user_id: i64,
    pub task_id: i64,
    pub team_id: Option<i64>,
    pub title: Option<String>,
    pub bot_ids: OpaqueJson,
    pub role: String,
    pub executor_namespace: Option<String>,
    pub executor_name: Option<String>,
    pub prompt: Option<String>,
    pub message_id: i64,
    pub parent_id: Option<i64>,
    pub status: String,
    pub progress: i64,
    pub result: Option<OpaqueJson>,
    pub error_message: Option<String>,
    pub created_at: Option<NaiveDateTime>,
    pub updated_at: Option<NaiveDateTime>,
    pub completed_at: Option<NaiveDateTime>,
    pub sender_type: Option<String>,
    pub sender_user_id: Option<i64>,
    pub reply_to_subtask_id: Option<i64>,
}

/// Resolve a bounded window only after checking ownership. Keep history payloads
/// and attachment contexts out of the candidate scan.
pub(crate) async fn recent_history(
    state: &crate::TaskViewsState,
    task_id: i64,
    owner: i64,
) -> brz_mysql::MysqlResult<SubtaskListing> {
    use wegent_task_store::task_store_statements::{
        owner_matches_task_id_labeled_statement, subtask_projection,
    };
    let tables = state.task_store.message_edit_tables(task_id).await?;
    let check = owner_matches_task_id_labeled_statement(&tables.tasks)
        .replacen('?', &task_id.to_string(), 1)
        .replacen('?', &owner.to_string(), 1);
    let owned: Option<MysqlRow> = state.mysql.fetch_optional(check, ()).await?;
    let mut listing = SubtaskListing {
        subtasks: vec![],
        contexts: None,
    };
    if owned.is_none() && !state.task_store.task_owner_matches(task_id, owner).await? {
        return Ok(listing);
    }
    let t = &tables.subtasks;
    let candidates: Vec<MysqlRow> = state.mysql.fetch_all(format!(
        "SELECT {t}.id AS {t}_id, {t}.message_id AS {t}_message_id, {t}.created_at AS {t}_created_at FROM {t} WHERE {t}.task_id = {task_id} ORDER BY {t}.message_id DESC, {t}.created_at DESC, {t}.id DESC LIMIT 100"
    ), ()).await?;
    if candidates.is_empty() {
        return Ok(listing);
    }
    let ids = candidates
        .iter()
        .rev()
        .map(|row| row.get_at::<i64>(0).map(|id| id.to_string()))
        .collect::<brz_mysql::MysqlResult<Vec<_>>>()?
        .join(", ");
    let rows: Vec<MysqlRow> = state
        .mysql
        .fetch_all(
            format!(
                "SELECT {} FROM {t} WHERE {t}.id IN ({ids})",
                subtask_projection(t)
            ),
            (),
        )
        .await?;
    for row in &rows {
        let subtask = decode_subtask(row, &format!("{t}_"))?;
        if subtask.task_id == task_id {
            listing.subtasks.push(subtask);
        }
    }
    // Match the bounded ORM history association. ContextRow only decodes
    // public metadata; never serialize the underlying attachment bytes.
    if !listing.subtasks.is_empty() {
        let selected = listing
            .subtasks
            .iter()
            .map(|row| row.id.to_string())
            .collect::<Vec<_>>()
            .join(", ");
        let query = wegent_task_store::task_store_listing::attached_subtask_contexts_statement()
            .replacen('?', &selected, 1);
        listing.contexts = Some(state.mysql.fetch_all(query, ()).await?);
    }
    Ok(listing)
}

fn decode_subtask_row(row: &MysqlRow) -> brz_mysql::MysqlResult<SubtaskRow> {
    decode_subtask(row, "")
}

fn decode_subtask(row: &MysqlRow, prefix: &str) -> brz_mysql::MysqlResult<SubtaskRow> {
    Ok(SubtaskRow {
        id: row.get_required(&format!("{prefix}id"))?,
        user_id: row.get_required(&format!("{prefix}user_id"))?,
        task_id: row.get_required(&format!("{prefix}task_id"))?,
        team_id: row.get(&format!("{prefix}team_id"))?,
        title: row.get(&format!("{prefix}title"))?,
        bot_ids: row
            .get_required::<brz_mysql::Json<OpaqueJson>>(&format!("{prefix}bot_ids"))?
            .0,
        role: row.get_required(&format!("{prefix}role"))?,
        executor_namespace: row.get(&format!("{prefix}executor_namespace"))?,
        executor_name: row.get(&format!("{prefix}executor_name"))?,
        prompt: row.get(&format!("{prefix}prompt"))?,
        message_id: row.get_required(&format!("{prefix}message_id"))?,
        parent_id: row.get(&format!("{prefix}parent_id"))?,
        status: row.get_required(&format!("{prefix}status"))?,
        progress: row.get_required(&format!("{prefix}progress"))?,
        result: row
            .get::<brz_mysql::Json<OpaqueJson>>(&format!("{prefix}result"))?
            .map(|json| json.0),
        error_message: row.get(&format!("{prefix}error_message"))?,
        created_at: row.get(&format!("{prefix}created_at"))?,
        updated_at: row.get(&format!("{prefix}updated_at"))?,
        completed_at: row.get(&format!("{prefix}completed_at"))?,
        sender_type: row.get(&format!("{prefix}sender_type"))?,
        sender_user_id: row.get(&format!("{prefix}sender_user_id"))?,
        reply_to_subtask_id: row.get(&format!("{prefix}reply_to_subtask_id"))?,
    })
}

/// One `subtask_contexts` row (`_attach_contexts`'s batch load).
#[derive(Debug, FromMysqlRow)]
pub struct ContextRow {
    pub subtask_contexts_id: i64,
    pub subtask_contexts_subtask_id: i64,
    pub subtask_contexts_context_type: String,
    pub subtask_contexts_name: Option<String>,
    pub subtask_contexts_status: Option<String>,
    #[mysql(rename = "subtask_contexts_type_data")]
    pub subtask_contexts_type_data: Option<Json<OpaqueJson>>,
}

/// `ShardedSubtaskStore._attach_contexts`: contexts ordered by id.
pub async fn list_contexts<M>(
    mysql: &M,
    subtask_ids: &[i64],
) -> brz_mysql::MysqlResult<Vec<ContextRow>>
where
    M: brz_mysql::Mysql,
{
    if subtask_ids.is_empty() {
        return Ok(Vec::new());
    }
    let ids = subtask_ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Mysql::fetch_all(
        mysql,
        &format!(
            "SELECT subtask_contexts.id AS subtask_contexts_id, \
             subtask_contexts.subtask_id AS subtask_contexts_subtask_id, \
             subtask_contexts.user_id AS subtask_contexts_user_id, \
             subtask_contexts.context_type AS subtask_contexts_context_type, \
             subtask_contexts.name AS subtask_contexts_name, \
             subtask_contexts.status AS subtask_contexts_status, \
             subtask_contexts.error_message AS subtask_contexts_error_message, \
             CASE WHEN subtask_contexts.context_type = 'remote_workspace_artifact' \
                 THEN X'' ELSE subtask_contexts.binary_data END AS subtask_contexts_binary_data, \
             subtask_contexts.image_base64 AS subtask_contexts_image_base64, \
             subtask_contexts.extracted_text AS subtask_contexts_extracted_text, \
             subtask_contexts.text_length AS subtask_contexts_text_length, \
             subtask_contexts.type_data AS subtask_contexts_type_data, \
             subtask_contexts.created_at AS subtask_contexts_created_at, \
             subtask_contexts.updated_at AS subtask_contexts_updated_at \n\
             FROM subtask_contexts \nWHERE subtask_contexts.subtask_id IN ({ids}) \
             ORDER BY subtask_contexts.id ASC"
        ),
        (),
    )
    .await
}

/// `add_group_chat_info_to_task`'s approved member count
/// (`task_detail_helpers.py:172-192`).
///
/// The source filters `copied_resource_id == 0` because approving a share
/// recipient also writes an approved `resource_members` row whose
/// `copied_resource_id` is the copied task; without the predicate the count
/// includes share records and the statement no longer matches the source SQL.
pub(crate) async fn count_approved_members<M>(
    mysql: &M,
    task_id: i64,
) -> brz_mysql::MysqlResult<usize>
where
    M: brz_mysql::Mysql,
{
    let rows: Vec<MysqlRow> = Mysql::fetch_all(
        mysql,
        format!(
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
         resource_members.updated_at AS resource_members_updated_at \n\
         FROM resource_members \nWHERE resource_members.resource_type = 'Task' \
         AND resource_members.resource_id = {task_id} AND resource_members.status = 'approved' \
         AND resource_members.copied_resource_id = 0"
        ),
        (),
    )
    .await?;
    Ok(rows.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delete_status_detected_in_json() {
        assert!(json_status_is_delete(&serde_json::json!({
            "status": {"status": "DELETE"}
        })));
        assert!(!json_status_is_delete(&serde_json::json!({
            "status": {"status": "PENDING"}
        })));
    }
    /// The join's second task read is the fork-history lineage read: the
    /// recorded ORM projection over the resolved physical table with the
    /// caller's owner filter (recording qs99), never another copy of the
    /// access check's active-task shape and never a routing template.
    #[test]
    fn the_join_lineage_read_is_the_owner_filtered_orm_projection() {
        let sql = task_owned_labeled_statement("tasks_0357");
        assert!(sql.starts_with("SELECT tasks_0357.id AS tasks_0357_id, "));
        assert!(sql.contains("tasks_0357.user_id AS tasks_0357_user_id"));
        assert!(sql.contains("\nFROM tasks_0357 \n"));
        assert!(sql.contains("WHERE tasks_0357.id = ? AND tasks_0357.user_id = ?"));
        assert!(sql.contains("\n LIMIT 1"));
        assert!(!sql.contains('`'));
        assert!(!sql.contains("{{"));
        assert!(!sql.contains("kind = 'Task'"));
        assert!(!sql.contains("SELECT id, user_id"));
        assert!(!sql.contains("JSON_EXTRACT"));
    }
}
