// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project-scoped active-task counting (`SqlAlchemyTaskStore` /
//! `ShardedTaskStore` `count_active_project_tasks` and
//! `count_active_tasks_by_project`).
//!
//! Split from [`crate::task_store::TaskStore`] so each source file stays
//! within the file-size bound; `TaskStore` extends this trait, so
//! `dyn TaskStore` still exposes the methods.
//!
//! `count_active_project_tasks` counts one filtered source (`tasks`); a
//! deployment with several disjoint task sources overrides it with one count
//! per source and sums them.
use std::collections::HashMap;

use async_trait::async_trait;
use brz_mysql::{Mysql, MysqlResult, MysqlRow};

use crate::task_store_project_summaries::count_active_project_task_summaries_read;
use crate::task_store_statements::{StatementArg, TASKS_TABLE};

/// Physical source for one owner's project deletion. The optional filter
/// restricts the existence check to this source's visible tasks. Detachment
/// still visits every owned row, including copies, on the same transaction.
pub struct ProjectDeletionSource {
    pub table: String,
    pub filter: Option<String>,
    pub detach: DetachMode,
}

#[derive(Clone, Copy)]
pub enum DetachMode {
    /// Avoid locking a range by writing the selected primary keys in order.
    ById,
    /// Synchronize the matching primary keys before one bulk update.
    Bulk,
}

/// `task_store.count_active_project_tasks`: how many active tasks belong to
/// `project_id`, optionally owned by `owner_user_id`, scoped to a client
/// origin, and matching the `title` keywords.
#[async_trait]
pub trait TaskStoreProjectCount: Send + Sync {
    fn project_deletion_sources(&self, _owner: i64) -> Vec<ProjectDeletionSource> {
        vec![ProjectDeletionSource {
            table: TASKS_TABLE.into(),
            filter: None,
            detach: DetachMode::ById,
        }]
    }

    async fn count_active_project_tasks(
        &self,
        project_id: i64,
        owner_user_id: Option<i64>,
        client_origin: Option<&str>,
        title: Option<&str>,
        include_pending_cleanup: bool,
    ) -> MysqlResult<i64>;

    /// `task_store.count_active_tasks_by_project`: the active-task count of
    /// each requested `(project_id, user_id)` pair, keyed by project id. An
    /// empty request returns no counts without a statement (the source's
    /// `if not project_owners: return {}` guard).
    async fn count_active_tasks_by_project(
        &self,
        project_owners: &[(i64, i64)],
        client_origin: Option<&str>,
    ) -> MysqlResult<HashMap<i64, i64>>;
}

/// The JSON deletion predicate as SQLAlchemy renders
/// `model.json["status"]["status"].as_string()`, qualified by `table`.
pub fn active_task_status_predicate(table: &str) -> String {
    format!(
        "coalesce(CASE JSON_EXTRACT(JSON_EXTRACT({table}.json, '$.\"status\"'), \
         '$.\"status\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(\
         JSON_EXTRACT({table}.json, '$.\"status\"'), '$.\"status\"')) END, '') != 'DELETE'"
    )
}

/// `SqlAlchemyTaskStore.count_active_tasks_by_project`'s grouped count for
/// `table`: the active non-deleted tasks of the requested project/owner pairs,
/// grouped by `project_id`. `with_entities(model.project_id, func.count(...))`
/// labels the grouped column `<table>_project_id`; that label is part of the
/// statement's observable SQL and of the row the count reads back.
fn count_active_tasks_by_project_statement(
    table: &str,
    client_origin: bool,
    pairs: usize,
) -> String {
    let placeholders = vec!["(?, ?)"; pairs].join(", ");
    let mut sql = format!(
        "SELECT {table}.project_id AS {table}_project_id, count({table}.id) AS count_1 \n\
         FROM {table} \n\
         WHERE {table}.kind = 'Task' AND {table}.is_active = 1 AND {}",
        active_task_status_predicate(table)
    );
    if client_origin {
        sql.push_str(&format!(" AND {table}.client_origin = ?"));
    }
    sql.push_str(&format!(
        " AND ({table}.project_id, {table}.user_id) IN ({placeholders}) \
         GROUP BY {table}.project_id"
    ));
    sql
}

/// The bound values of [`count_active_tasks_by_project_statement`], in the
/// statement's placeholder order: the optional origin, then each pair.
fn count_active_tasks_by_project_args(
    project_owners: &[(i64, i64)],
    client_origin: Option<&str>,
) -> Vec<StatementArg> {
    let mut args =
        Vec::with_capacity(project_owners.len() * 2 + usize::from(client_origin.is_some()));
    if let Some(origin) = client_origin {
        args.push(StatementArg::Str(origin.to_string()));
    }
    for (project_id, user_id) in project_owners {
        args.push(StatementArg::Int(*project_id));
        args.push(StatementArg::Int(*user_id));
    }
    args
}

/// `SqlAlchemyTaskStore.count_active_tasks_by_project` on the base table.
/// `table` is the physical table a deployment's store reads (the sharded
/// store sums its own base and shard reads instead).
pub async fn count_active_tasks_by_project_read<M: Mysql>(
    mysql: &M,
    table: &str,
    project_owners: &[(i64, i64)],
    client_origin: Option<&str>,
) -> MysqlResult<HashMap<i64, i64>> {
    if project_owners.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = count_active_tasks_by_project_statement(
        table,
        client_origin.is_some(),
        project_owners.len(),
    );
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(
            sql,
            count_active_tasks_by_project_args(project_owners, client_origin),
        )
        .await?;
    let mut counts = HashMap::with_capacity(rows.len());
    let project_column = format!("{table}_project_id");
    for row in &rows {
        let project_id: i64 = row.get_required(&project_column)?;
        let count: i64 = row.get_required("count_1")?;
        *counts.entry(project_id).or_insert(0) += count;
    }
    Ok(counts)
}

/// `SqlAlchemyTaskStore.count_active_project_tasks`: the single
/// `count(tasks.id)` read of the base `tasks` table. The predicate order
/// mirrors the source `_filter_active_project_tasks(...).filter(project_id)`
/// rendering (kind/is_active/status, the optional `user_id` and
/// `client_origin`, the optional title filter, then `project_id`).
pub async fn count_active_project_tasks_read<M: Mysql>(
    mysql: &M,
    project_id: i64,
    owner_user_id: Option<i64>,
    client_origin: Option<&str>,
    title: Option<&str>,
    include_pending_cleanup: bool,
) -> MysqlResult<i64> {
    count_active_project_task_summaries_read(
        mysql,
        project_id,
        owner_user_id,
        client_origin,
        title,
        include_pending_cleanup,
    )
    .await
}

#[async_trait]
impl<M: Mysql> TaskStoreProjectCount for crate::task_store_default::DefaultTaskStore<M> {
    async fn count_active_project_tasks(
        &self,
        project_id: i64,
        owner_user_id: Option<i64>,
        client_origin: Option<&str>,
        title: Option<&str>,
        include_pending_cleanup: bool,
    ) -> MysqlResult<i64> {
        count_active_project_tasks_read(
            &self.mysql,
            project_id,
            owner_user_id,
            client_origin,
            title,
            include_pending_cleanup,
        )
        .await
    }

    async fn count_active_tasks_by_project(
        &self,
        project_owners: &[(i64, i64)],
        client_origin: Option<&str>,
    ) -> MysqlResult<HashMap<i64, i64>> {
        count_active_tasks_by_project_read(&self.mysql, TASKS_TABLE, project_owners, client_origin)
            .await
    }
}
