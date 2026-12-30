// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The [`TaskStore`] extension-point trait for task and subtask row reads.
//!
//! `task_store` keeps the default store implementation and re-exports this
//! trait; the declaration lives here so that module stays within the file-size
//! bound. The same reason already split [`crate::task_store_public_share`] and
//! [`crate::task_store_project_count`].
use async_trait::async_trait;
use brz_mysql::{MysqlResult, MysqlRow, MysqlService};
use chrono::NaiveDateTime;

use crate::task_store_edit::MessageEditTables;
use crate::task_store_listing::{OwnedTaskPage, SubtaskListing};
use crate::task_store_silent_exit::SilentExitStatusChange;
use crate::task_store_subtask_content::SubtaskContentField;
use crate::task_store_tables::TableTemplates;

/// `mark_task_subtasks_deleted`'s outcome: the bulk update's affected rows
/// plus the FAILED ASSISTANT rows `_queue_bulk_status_metrics` queued for the
/// after-commit task-run metric publish, stamped with the queue-time clock
/// (`queue_bulk_subtask_status_metrics`'s `state_changed_at`).
pub struct DeletedSubtasks {
    /// The bulk UPDATE's affected-row count.
    pub rows_affected: u64,
    /// The queued FAILED ASSISTANT rows, in read order.
    pub failed_assistant: Vec<MysqlRow>,
    /// The one `datetime.now()` read every queued event is stamped with.
    pub queued_at: NaiveDateTime,
}

impl DeletedSubtasks {
    /// An outcome that queued nothing: no rows were read or updated, so no
    /// metric publish follows it.
    pub fn unchanged() -> Self {
        Self {
            rows_affected: 0,
            failed_assistant: Vec::new(),
            queued_at: chrono::Local::now().naive_local(),
        }
    }
}

#[async_trait]
pub trait TaskStore:
    crate::task_store_create::TaskStoreCreate
    + crate::task_store_archive::TaskStoreArchive
    + crate::task_store_project_count::TaskStoreProjectCount
    + crate::task_store_project_summaries::TaskStoreProjectSummaries
    + crate::task_store_public_share::TaskStorePublicShare
    + crate::task_store_maintenance::TaskStoreMaintenance
    + crate::task_store_background::TaskStoreBackground
{
    /// Apply this store's table routing to an independently opened MySQL pool.
    fn with_task_routing(&self, mysql: MysqlService) -> MysqlService {
        mysql
    }

    /// `task_store.list_by_ids` for the running task ids reported by one
    /// device: `user_id` owns the tasks, `task_ids` are the reported ids. An
    /// empty `task_ids` issues no statement.
    async fn list_running_tasks(
        &self,
        user_id: i64,
        task_ids: &[i64],
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.get_active_task`: the task row for `task_id` when its kind
    /// is `Task` and it is active.
    async fn get_active_task(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `task_store.get_regular_active_task`: the task row for `task_id` when
    /// its kind is `Task`, its namespace is not `system`, and it is the
    /// regular active state (`TaskKnowledgeBaseService.get_task`, reached by
    /// both bound-knowledge-base chains).
    async fn get_regular_active_task(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// Return the owner of a regular active task. Stores can project just that column.
    async fn regular_active_task_owner(&self, task_id: i64) -> MysqlResult<Option<i64>> {
        use crate::task_store_statements::task_column_index;
        let column = task_column_index("user_id").expect("mapped task owner");
        self.get_regular_active_task(task_id)
            .await?
            .map(|task| task.get_at(column))
            .transpose()
    }

    /// `task_access_store._get_accessible_task`: the active task row the
    /// access store authorizes a viewer against. Unlike `get_active_task`,
    /// this read is not preceded by the store's legacy owner/migrated-copy
    /// probes: the access store reads the table the id's own encoding
    /// selects, so an id that the owner-probed read resolves to another
    /// table still reads the id's own table here.
    async fn get_accessible_task(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `task_access_store.get_runtime_state`: the viewer-authorized runtime
    /// checkpoint for `task_id`, or no row when the task is absent, inactive,
    /// JSON-deleted, or not visible to `user_id`.
    async fn get_runtime_state(&self, task_id: i64, user_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `_get_accessible_task`'s owner projection of an active task.
    async fn get_task_owner_id(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.list_by_task_ordered` with `order_by="id"` and the
    /// optional `message_ids` filter. `Some(empty)` issues no statement.
    async fn list_subtasks_ordered(
        &self,
        task_id: i64,
        message_ids: Option<&[i64]>,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.list_recent_task_team_refs` (`recent_team_refs.py`): the
    /// owner's recent non-group tasks carrying no approved member, projected to
    /// the `metadata.labels.taskType` and `spec.teamRef` JSON extracts, newest
    /// first and limited to one page. `mode` restricts the task-type label
    /// before the limit; a deployment's sharded store applies it to every
    /// physical source and merges them before the final limit.
    async fn list_recent_task_team_refs(
        &self,
        user_id: i64,
        limit: i64,
        mode: Option<&str>,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// Read the recent-team projection on the caller's request transaction.
    async fn list_recent_task_team_refs_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        user_id: i64,
        limit: i64,
        mode: Option<&str>,
    ) -> MysqlResult<Vec<MysqlRow>> {
        sql.fetch_all_rows(
            crate::request_sql::RouteKey::None,
            &crate::task_store::recent_task_team_refs_statement("tasks", mode),
            vec![
                wegent_backend_persistence::sql_support::StatementArg::Int(user_id),
                wegent_backend_persistence::sql_support::StatementArg::Int(limit),
            ],
        )
        .await
    }

    /// `_batch_query_workspaces`: workspace rows by `(user_id, namespace,
    /// name)` reference. An empty ref list issues no statement.
    async fn list_workspaces_by_ref(
        &self,
        user_id: i64,
        refs: &[(String, String)],
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `list_personal_task_candidates_after`: one page of the owner's personal
    /// task candidates, newest ID first, within the 10,000-task history window.
    async fn list_personal_task_candidates(
        &self,
        user_id: i64,
        limit: i64,
        cursor: Option<i64>,
        client_origin: Option<&str>,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.list_owned_task_ids`: one page of the user's owned active
    /// non-system tasks, newest `(created_at, id)` first, plus the source
    /// total. The caller passes `limit + extra_limit` as `limit`; a sharded
    /// deployment merges the base and owner-shard tables.
    async fn list_owned_task_ids(
        &self,
        user_id: i64,
        skip: i64,
        limit: i64,
    ) -> MysqlResult<OwnedTaskPage>;

    /// `task_store.list_accessible_task_ids`: one page of the user's accessible
    /// active non-system tasks (owned or approved member), newest `created_at`
    /// first, plus the source's distinct count. The caller passes
    /// `limit + extra_limit` as `limit`.
    async fn list_accessible_task_ids(
        &self,
        user_id: i64,
        skip: i64,
        limit: i64,
    ) -> MysqlResult<OwnedTaskPage>;

    /// `task_store.list_by_ids`: the full task projection for `task_ids` with
    /// no owner filter. An empty `task_ids` issues no statement.
    async fn list_tasks_by_ids(&self, task_ids: &[i64]) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.list_group_task_ids_for_accessible_user`: the ids of the
    /// user's active non-system group-chat tasks they own or hold an approved
    /// membership in. The single-table store reads the owner rows and the
    /// joined member rows; the sharded store resolves the member rows through
    /// `list_by_ids` and filters them in Rust.
    async fn list_group_task_ids_for_accessible_user(&self, user_id: i64) -> MysqlResult<Vec<i64>>;

    /// `task_store.count_non_deleted_by_ids`: how many of `task_ids` are not
    /// JSON-deleted. An empty `task_ids` issues no statement and counts zero.
    async fn count_non_deleted_by_ids(&self, task_ids: &[i64]) -> MysqlResult<i64>;

    /// `task_store.list_by_ids_ordered`: the page of `task_ids` after the
    /// optional `DELETE` exclusion, ordered by `order_field` (`id`,
    /// `created_at`, or `updated_at`, validated by the caller), then bounded by
    /// `skip`/`limit`. The single-table store orders in SQL; the sharded store
    /// re-orders by the caller's `task_ids` order.
    async fn list_by_ids_ordered(
        &self,
        task_ids: &[i64],
        order_field: &str,
        descending: bool,
        skip: i64,
        limit: Option<i64>,
        exclude_deleted: bool,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.get_workspace_by_ref`: the owner's workspace row for that
    /// reference, or no row when the deployment resolves none.
    async fn get_workspace_by_ref(
        &self,
        owner_user_id: i64,
        name: &str,
        namespace: &str,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// Full task projections for mutations. Shards may label columns by physical table.
    async fn owned_task_for_edit(
        &self,
        task_id: i64,
        user_id: i64,
        origin: Option<&str>,
    ) -> MysqlResult<Option<MysqlRow>> {
        self.get_owned_active_task(task_id, user_id, origin).await
    }

    async fn workspace_for_edit(
        &self,
        user_id: i64,
        name: &str,
        namespace: &str,
    ) -> MysqlResult<Option<MysqlRow>> {
        self.get_workspace_by_ref(user_id, name, namespace).await
    }

    /// `SubtaskStore.list_by_task_for_user_ordered`: the task's subtasks that
    /// belong to one user, ordered by `message_id`.
    async fn list_subtasks_for_user(
        &self,
        task_id: i64,
        user_id: i32,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `subtask_store.list_by_task_for_user_ordered`: the labeled full
    /// subtask projection for one task and user, ordered `message_id ASC`.
    /// The queued/background response render issues this source statement
    /// instead of the id-page read behind [`Self::list_subtasks_for_user`].
    async fn list_subtasks_for_user_ordered_labeled(
        &self,
        task_id: i64,
        user_id: i32,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.get_task_by_states` with `states = [STATE_ACTIVE]` and an
    /// explicit owner.
    async fn get_active_task_owned(
        &self,
        task_id: i64,
        owner_user_id: i32,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// [`Self::get_active_task_owned`] on the caller's request transaction.
    async fn get_active_task_owned_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i32,
    ) -> MysqlResult<Option<MysqlRow>> {
        self.get_active_task_owned(task_id, owner_user_id).await
    }

    /// Route a transactional lock to the same physical task as a write.
    async fn task_write_route_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
    ) -> MysqlResult<crate::request_sql::RouteKey> {
        Ok(crate::request_sql::RouteKey::Task(task_id as u64))
    }

    /// Read an owned regular or subscription task on the request transaction.
    async fn get_active_states_task_owned_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i32,
    ) -> MysqlResult<Option<MysqlRow>> {
        use crate::request_sql::RouteKey;
        use crate::sql_support::StatementArg;
        use crate::task_store_statements::active_states_task_owned_statement;

        sql.fetch_optional_row(
            RouteKey::Task(task_id as u64),
            &active_states_task_owned_statement(self.table_templates().tasks),
            vec![
                StatementArg::Int(task_id),
                StatementArg::Int(i64::from(owner_user_id)),
            ],
        )
        .await
    }

    /// `task_store.get_task_by_states` with `states =
    /// TaskResource.is_active_query()` (`[STATE_ACTIVE,
    /// STATE_SUBSCRIPTION]`) and no owner filter (the internal
    /// workspace-archive endpoints' `_get_active_task`): the active `Task` row
    /// of `task_id`, whichever user owns it.
    async fn get_active_task_any_owner(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.get_by_id`: one subtask's `(id, user_id, task_id)`.
    async fn get_subtask_ref(&self, subtask_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `SubtaskStore.get_latest_assistant_for_user_by_statuses`: the newest
    /// assistant subtask of `task_id`/`user_id` whose status is one of
    /// `statuses`, or no row. An empty `statuses` issues no statement.
    async fn latest_assistant_for_user_by_statuses(
        &self,
        task_id: i64,
        user_id: i32,
        statuses: &[&str],
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.get_running_assistant_for_user`: the caller's running
    /// assistant subtask of `task_id` (`role = ASSISTANT`, `status = RUNNING`).
    /// The source query has no ordering.
    async fn running_assistant_for_user(
        &self,
        task_id: i64,
        user_id: i64,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.update_fields` for the cancel flow: mark one subtask
    /// COMPLETED with its partial result. Returns the affected row count.
    async fn update_subtask_completed(
        &self,
        task_id: i64,
        subtask_id: i64,
        result_json: &str,
        updated_at: &str,
        completed_at: &str,
    ) -> MysqlResult<u64>;

    /// `subtask_store.update_fields` for `_cancel_chat_shell_task`: mark one
    /// running assistant subtask CANCELLED with progress 100.
    /// `reset_error_message` mirrors the ORM dirty-column check for the
    /// source's `error_message=""` argument. `task_id` selects the physical
    /// table on a sharded deployment.
    async fn update_subtask_cancelled(
        &self,
        task_id: i64,
        subtask_id: i64,
        updated_at: &str,
        completed_at: &str,
        reset_error_message: bool,
    ) -> MysqlResult<u64>;

    /// `db.refresh(subtask)`: re-read one subtask row by primary key.
    async fn refresh_subtask(&self, task_id: i64, subtask_id: i64)
    -> MysqlResult<Option<MysqlRow>>;

    /// [`Self::refresh_subtask`] on the caller's request transaction.
    async fn refresh_subtask_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        subtask_id: i64,
    ) -> MysqlResult<Option<MysqlRow>> {
        self.refresh_subtask(task_id, subtask_id).await
    }

    /// `subtask_store.list_by_user` (limit 1): the newest subtask of one user.
    async fn get_latest_subtask_ref_for_user(&self, user_id: i32) -> MysqlResult<Option<MysqlRow>>;

    /// `task_store.get_by_id`: one task's `(id, user_id, kind)`.
    async fn get_task_ref(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `TaskStore.get_by_id`: the full task projection.
    async fn get_task(&self, task_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.get_by_id`: the full subtask row for `subtask_id`
    /// (`db.query(Subtask)`), positioned as [`subtask_by_id_statement`]
    /// projects it.
    async fn get_subtask(&self, subtask_id: i64) -> MysqlResult<Option<MysqlRow>>;

    /// Read one history turn with its deployment's owner guard.
    async fn history_subtask(
        &self,
        mysql: &brz_mysql::MysqlService,
        subtask_id: i64,
        owner: i64,
    ) -> MysqlResult<Option<MysqlRow>> {
        crate::task_store_history::base_history_subtask(mysql, subtask_id, owner).await
    }

    /// Preserve the subtask result and mark it complete for the system MCP tool.
    async fn mark_subtask_silent_exit(
        &self,
        mysql: &brz_mysql::MysqlService,
        subtask_id: i64,
        reason: &str,
    ) -> MysqlResult<Option<SilentExitStatusChange>>;

    /// `subtask_store.update_fields` for the message-content update plus
    /// `db.commit()`: flush the one dirty content column (when the source's
    /// attribute history or `flag_modified` marks it) and `updated_at`, keyed
    /// by the subtask's primary key.
    async fn update_subtask_content(
        &self,
        subtask_id: i64,
        field: Option<&SubtaskContentField>,
        updated_at: &str,
    ) -> MysqlResult<()>;

    /// `subtask_store.list_by_task` (`query.all()`, no ordering): the task's
    /// subtasks.
    async fn list_subtasks_by_task(&self, task_id: i64) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.list_active_project_tasks`: the active tasks of one project
    /// owned by `owner_user_id`, newest `updated_at` first.
    async fn list_active_project_tasks(
        &self,
        project_id: i64,
        owner_user_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `task_store.get_active_project_task`: the active task of one project
    /// owned by `owner_user_id`, optionally scoped to a client origin.
    async fn get_active_project_task(
        &self,
        task_id: i64,
        project_id: i64,
        owner_user_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `task_store.update_fields(project_id = 0)` followed by
    /// `task_store.update_json`: one committed update that clears the task's
    /// project link and rewrites its CRD JSON. `owner_user_id` lets a
    /// deployment resolve the same table `get_active_project_task` read.
    async fn set_task_project_and_json(
        &self,
        task_id: i64,
        project_id: i64,
        owner_user_id: i64,
        json: &str,
        updated_at: chrono::NaiveDateTime,
    ) -> MysqlResult<()>;

    /// `db.refresh(task)`: the task row re-read by primary key after the
    /// project-link write commits. `owner_user_id` lets a deployment resolve
    /// the same table the write targeted.
    async fn refresh_task(&self, task_id: i64, owner_user_id: i64)
    -> MysqlResult<Option<MysqlRow>>;

    /// [`Self::refresh_task`] on the caller's request transaction.
    async fn refresh_task_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i64,
    ) -> MysqlResult<Option<MysqlRow>> {
        self.refresh_task(task_id, owner_user_id).await
    }

    /// `task_store.clear_project_for_owned_tasks`: detach one project's tasks
    /// owned by `owner_user_id` by setting `project_id = 0`, returning the
    /// number of rows the store updated. A single-table deployment runs one
    /// update; a sharded deployment clears the base table and the owner's
    /// shard.
    async fn clear_project_for_owned_tasks(
        &self,
        project_id: i64,
        owner_user_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<u64>;

    /// `task_store.get_by_id` restricted to one owner: the full task
    /// projection of that owner's task.
    async fn get_task_owned(
        &self,
        task_id: i64,
        owner_user_id: i64,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.list_ids_by_task`: the task's subtask ids.
    async fn list_subtask_ids_by_task(&self, task_id: i64) -> MysqlResult<Vec<MysqlRow>>;

    async fn list_task_attachment_contexts_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
    ) -> MysqlResult<Vec<MysqlRow>> {
        crate::task_store_runtime_reads::task_attachments_on(
            sql,
            self.table_templates().subtasks,
            task_id,
            crate::request_sql::RouteKey::Task(task_id as u64),
        )
        .await
    }

    async fn list_executor_reference_page_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        after_id: i64,
    ) -> MysqlResult<Vec<MysqlRow>> {
        sql.fetch_all_rows(
            crate::request_sql::RouteKey::Task(task_id as u64),
            &crate::task_store_runtime_reads::executor_reference_page_statement(
                self.table_templates().subtasks,
            ),
            vec![
                crate::task_store_statements::StatementArg::Int(task_id),
                crate::task_store_statements::StatementArg::Int(after_id),
            ],
        )
        .await
    }

    /// `subtask_store.list_by_task`: the page of fully-loaded subtask rows for
    /// one task, ordered `message_id, created_at` ascending. `owner_user_id`
    /// carries the non-member filter the caller's `is_member` produced (`Some`
    /// restricts to that owner, `None` keeps the member view);
    /// `before_message_id` bounds older messages, and `from_latest` selects
    /// the descending page before the store restores ascending id order, as
    /// the source does.
    async fn list_subtasks_by_task_for_page(
        &self,
        task_id: i64,
        owner_user_id: Option<i32>,
        before_message_id: Option<i64>,
        from_latest: bool,
        skip: i64,
        limit: i64,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `subtask_store.count_by_task_for_user`: the number of subtasks of one
    /// task, with the optional non-member owner filter.
    async fn count_subtasks_for_task(
        &self,
        task_id: i64,
        owner_user_id: Option<i32>,
    ) -> MysqlResult<i64>;

    /// `subtask_store.list_by_task_ordered` with the source's default
    /// `order_by`: the task's subtasks ordered `message_id`, `created_at`,
    /// with the contexts the source attaches on the path that reads a table
    /// the deployment resolved itself.
    async fn list_subtasks_by_task_ordered(
        &self,
        task_id: i64,
        owner_user_id: i64,
    ) -> MysqlResult<SubtaskListing>;

    /// Project only ids and ordering fields; never hydrate discarded fork rows.
    async fn list_subtask_history_candidates_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i64,
        window: crate::task_store_history::SubtaskHistoryWindow,
    ) -> MysqlResult<Vec<crate::task_store_history::HistoryCandidate>> {
        crate::task_store_history::history_candidates_on(
            sql,
            self.table_templates(),
            task_id,
            Some(owner_user_id),
            window,
            crate::request_sql::RouteKey::Task(task_id as u64),
        )
        .await
    }

    async fn load_subtask_history_payloads_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i64,
        ids: &[i64],
    ) -> MysqlResult<Vec<MysqlRow>> {
        crate::task_store_history::history_payloads_on(
            sql,
            self.table_templates(),
            task_id,
            Some(owner_user_id),
            ids,
            crate::request_sql::RouteKey::Task(task_id as u64),
        )
        .await
    }

    /// A bounded preparation read on the same transaction as the inserted pair.
    async fn list_subtasks_history_window_on(
        &self,
        sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i64,
        window: crate::task_store_history::SubtaskHistoryWindow,
    ) -> MysqlResult<Vec<MysqlRow>> {
        let candidates = self
            .list_subtask_history_candidates_on(sql, task_id, owner_user_id, window)
            .await?;
        let ids: Vec<_> = candidates.into_iter().rev().map(|row| row.id).collect();
        self.load_subtask_history_payloads_on(sql, task_id, owner_user_id, &ids)
            .await
    }

    /// [`Self::list_subtasks_by_task_ordered`] on the caller's request
    /// transaction.
    async fn list_subtasks_by_task_ordered_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i64,
    ) -> MysqlResult<SubtaskListing> {
        self.list_subtasks_by_task_ordered(task_id, owner_user_id)
            .await
    }

    /// Read subtasks for a Socket.IO join. Deployments may override the owner check.
    async fn list_subtasks_by_task_ordered_in_sql(
        &self,
        task_id: i64,
        owner_user_id: i64,
    ) -> MysqlResult<SubtaskListing> {
        self.list_subtasks_by_task_ordered(task_id, owner_user_id)
            .await
    }

    /// `TaskForkHistoryResolver.resolve_for_task` -> `resolve_lineage` ->
    /// `_lineage_task`'s depth-0 read for the current task: the owner-guarded
    /// primary-key projection the source issues before it breaks on
    /// `fork is None`. Distinct from the qs23 owner guard even though the SQL
    /// shape is the same.
    ///
    /// The default issues no statement so stores without a request transaction
    /// (test doubles) are unchanged; the real stores override it.
    async fn lineage_task_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        _task_id: i64,
        _owner_user_id: i64,
    ) -> MysqlResult<Option<MysqlRow>> {
        Ok(None)
    }

    /// `task_store.get_active_non_deleted_task`: the active task of one id,
    /// before the caller's `_is_json_deleted` filter.
    async fn get_active_task_by_id(
        &self,
        task_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `_owner_matches_task_id`: whether `owner_user_id` owns the task, or is
    /// the only user its subtasks belong to.
    async fn task_owner_matches(&self, task_id: i64, owner_user_id: i64) -> MysqlResult<bool>;

    /// `task_store.get_active_or_archived_task`: the task row for `task_id`
    /// when it is an active or archived `Task`, optionally scoped to a client
    /// origin. This read carries no owner filter; the delete path checks the
    /// owner itself.
    async fn get_active_or_archived_task(
        &self,
        task_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `_handle_member_leave`'s `task_store.get_active_task`: the active task
    /// for `task_id`, optionally scoped to a client origin, with no owner
    /// filter.
    async fn get_active_task_for_origin(
        &self,
        task_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `task_store.get_owned_active_task`: the active task of `task_id` owned
    /// by `user_id`, optionally scoped to a client origin.
    async fn get_owned_active_task(
        &self,
        task_id: i64,
        user_id: i64,
        client_origin: Option<&str>,
    ) -> MysqlResult<Option<MysqlRow>>;

    /// `subtask_store.list_by_task_unfiltered`: every subtask of `task_id`,
    /// with the owner filter the resolved table requires. A `None` owner is
    /// the source's `owner_user_id=None` short-circuit: no owner guard and no
    /// `user_id` predicate.
    async fn list_subtasks_by_task_unfiltered(
        &self,
        task_id: i64,
        owner_user_id: Option<i64>,
    ) -> MysqlResult<Vec<MysqlRow>>;

    /// `_queue_bulk_status_metrics`'s read plus `mark_task_subtasks_deleted`:
    /// the failed assistant subtasks are read first (for run metrics), then
    /// the matching subtask ids, then every subtask of `task_id` is set to
    /// `DELETE`. Returns the update's affected rows, the queued FAILED
    /// ASSISTANT rows, and the queue-time clock the after-commit metric
    /// publish reuses as `state_changed_at`.
    async fn mark_task_subtasks_deleted(
        &self,
        task_id: i64,
        owner_user_id: i64,
        updated_at: &str,
    ) -> MysqlResult<DeletedSubtasks>;

    /// `task_store.soft_delete_task`: rewrite the task's json, clear its active
    /// flag, and stamp `updated_at`.
    async fn soft_delete_task(
        &self,
        task_id: i64,
        owner_user_id: i64,
        json: &str,
        updated_at: &str,
    ) -> MysqlResult<u64>;

    /// `task_store.update_json` on a task or workspace row: rewrite its json
    /// and stamp `updated_at`.
    async fn update_task_json(
        &self,
        task_id: i64,
        owner_user_id: i64,
        json: &str,
        updated_at: &str,
    ) -> MysqlResult<u64>;

    /// [`Self::update_task_json`] on the caller's request transaction.
    async fn update_task_json_on(
        &self,
        _sql: &mut dyn crate::request_sql::RequestSql,
        task_id: i64,
        owner_user_id: i64,
        json: &str,
        updated_at: &str,
    ) -> MysqlResult<u64> {
        self.update_task_json(task_id, owner_user_id, json, updated_at)
            .await
    }

    /// `subtask_store.has_running_assistant`: whether `task_id` still has a
    /// `PENDING` or `RUNNING` assistant subtask, which blocks message editing.
    async fn has_running_assistant(&self, task_id: i64) -> MysqlResult<bool>;

    /// Resolve physical subtask tables for a bounded batch of conversation anchors.
    async fn conversation_tables(&self, ids: &[i64]) -> MysqlResult<Vec<(String, Vec<i64>)>> {
        Ok(vec![("subtasks".into(), ids.to_vec())])
    }

    /// The physical `tasks` / `subtasks` tables and owner-filter form the
    /// message-edit write transaction targets
    /// (`task_model_for_task_id` / `subtask_model_for_task_id` and their
    /// legacy lookups). The caller then runs
    /// [`crate::task_store_edit::commit_message_edit`] on the application's
    /// `MysqlService`.
    async fn message_edit_tables(&self, task_id: i64) -> MysqlResult<MessageEditTables>;

    /// `_is_streaming_subtask_active`: the cached streaming subtask row,
    /// selected through this deployment's table routing.
    async fn streaming_subtask_by_id(
        &self,
        subtask_id: i64,
    ) -> MysqlResult<Option<crate::task_store_tables::StreamingSubtask>>;

    /// `_get_active_streaming_from_db`
    /// (`SubtaskStore.get_latest_running_assistant_by_task`): the task's
    /// latest running assistant subtask, through this deployment's routing.
    async fn latest_running_assistant_subtask(
        &self,
        task_id: i64,
    ) -> MysqlResult<Option<crate::task_store_tables::StreamingSubtask>>;

    /// This deployment's physical `tasks` / `subtasks` table templates.
    fn table_templates(&self) -> TableTemplates;

    /// Whether subscription sessions require a separate owner probe on the
    /// routed task table. Base tables check ownership in the listing itself.
    fn subscription_owner_probe(&self, _task_id: i64) -> bool {
        false
    }

    /// Optional transaction-local table selection for indirectly routed ids.
    fn task_lookup(&self, _id: i64) -> Option<crate::task_store_edit::TaskLookup> {
        None
    }

    /// Group candidate owners by the task table holding their current writes.
    /// For non-base tables, callers must also check unmigrated base rows.
    fn task_tables_for_owners(&self, owners: &[i64]) -> Vec<(String, Vec<i64>)> {
        vec![("tasks".into(), owners.to_vec())]
    }

    /// The physical `subtasks` tables a query without a shard key must read.
    ///
    /// The default store owns one table. A deployment that shards `subtasks`
    /// returns every shard, mirroring the source's sharded session, which fans
    /// a filter without a task id out across all of them.
    fn subtask_tables(&self) -> Vec<String> {
        single_subtask_table(self.table_templates())
    }
}

/// The default store owns one physical `subtasks` table.
#[must_use]
pub fn single_subtask_table(templates: TableTemplates) -> Vec<String> {
    vec![templates.subtasks.to_string()]
}
