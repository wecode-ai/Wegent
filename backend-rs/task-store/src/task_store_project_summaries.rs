// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Paged project-task list reads
//! (`app.stores.tasks.project_task_queries.list_project_tasks` ->
//! `task_store.list_active_project_tasks` ->
//! `app.stores.tasks.project_task_summaries.list_project_task_summaries`).
//!
//! The source list reads only the JSON leaves the projection consumes, orders
//! by `(created_at, id)` descending, and bounds the page with `LIMIT`/`OFFSET`
//! or an opaque `(created_at, id)` cursor. A deployment that splits task
//! storage into disjoint sources renders the same projection per source,
//! merges, re-orders, and finally slices the requested page; the store keeps
//! that source fan-out behind [`TaskStoreProjectSummaries`].

use async_trait::async_trait;
use brz_mysql::{Json, Mysql, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;

use crate::task_store_default::DefaultTaskStore;
use crate::task_store_project_count::active_task_status_predicate;
use crate::task_store_statements::StatementArg;

/// The core task columns of the summary query are labeled
/// `<table>_<column>` so every source can be decoded independently of the
/// physical table name.
fn summary_projection(table: &str, data: &str) -> String {
    format!(
        "{table}.id AS {table}_id, {data}.name AS {table}_name, \
         {data}.project_id AS {table}_project_id, \
         {data}.created_at AS {table}_created_at, \
         {data}.updated_at AS {table}_updated_at, \
         {data}.is_active AS task_active_state, \
         JSON_EXTRACT({data}.json, '$.\"spec\".\"title\"') AS title, \
         JSON_EXTRACT({data}.json, '$.\"spec\".\"device_id\"') AS device_id, \
         JSON_EXTRACT({data}.json, '$.\"spec\".\"is_group_chat\"') AS is_group_chat, \
         JSON_EXTRACT({data}.json, \
         '$.\"spec\".\"execution\".\"workspace\".\"source\"') AS workspace_source, \
         JSON_EXTRACT({data}.json, \
         '$.\"spec\".\"execution\".\"workspace\".\"path\"') AS workspace_path, \
         JSON_EXTRACT({data}.json, '$.\"status\".\"status\"') AS status"
    )
}

/// `filter_tasks_by_title(..., use_name_fallback=True)`:
/// `lower(coalesce(coalesce(nullif(<spec.title>, ''), name), '')).contains(...)`.
fn title_predicate(table: &str) -> String {
    format!(
        "(lower(coalesce(coalesce(nullif(CASE JSON_EXTRACT({table}.json, \
         '$.\"spec\".\"title\"') WHEN 'null' THEN NULL ELSE \
         JSON_UNQUOTE(JSON_EXTRACT({table}.json, '$.\"spec\".\"title\"')) END, ''), \
         {table}.name), '')) LIKE concat('%', ?, '%') ESCAPE '/')"
    )
}

/// Escape one `LIKE` pattern the way SQLAlchemy's `autoescape=True` does: the
/// escape character and both wildcards take a leading `/`.
#[must_use]
pub fn escape_like_pattern(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        if matches!(character, '/' | '%' | '_') {
            escaped.push('/');
        }
        escaped.push(character);
    }
    escaped
}

/// One source of the summary query. `source_predicate` is the already-rendered
/// `user_id IN (...)`/`NOT EXISTS` prefix a deployment's disjoint sources
/// apply before the shared active-task filters.
pub struct ProjectTaskSummaryQuery<'a> {
    pub table: &'a str,
    pub source_predicate: Option<&'a str>,
    pub client_origin: Option<&'a str>,
    pub before: Option<(NaiveDateTime, i64)>,
    pub title: Option<&'a str>,
    pub include_pending_cleanup: bool,
    pub owner_user_id: Option<i64>,
    pub project_id: i64,
    /// None selects all tasks for project detail, newest update first.
    pub limit: Option<i64>,
    pub offset: i64,
}

impl ProjectTaskSummaryQuery<'_> {
    /// `list_project_task_summaries`'s `SELECT`.
    #[must_use]
    pub fn select_statement(&self) -> String {
        let table = self.table;
        // MySQL filesort can carry the entire JSON column even when it is only
        // used in a predicate. Sort the narrow driving table and read JSON by
        // primary key, keeping status and title checks before LIMIT.
        let (data, join) = if self.limit.is_some() {
            (
                "task_data",
                format!(" STRAIGHT_JOIN {table} AS task_data ON task_data.id = {table}.id"),
            )
        } else {
            (table, String::new())
        };
        let mut sql = format!(
            "SELECT {} FROM {table}{join} WHERE ",
            summary_projection(table, data)
        );
        self.push_filters(&mut sql, data);
        sql.push_str(&format!(" AND {table}.project_id = ?"));
        if self.limit.is_none() {
            sql.push_str(&format!(
                " ORDER BY {table}.updated_at DESC, {table}.id DESC"
            ));
            return sql;
        }
        if self.before.is_some() {
            // `or_(created_at < before, and_(created_at == before, id < before_id))`.
            sql.push_str(&format!(
                " AND ({table}.created_at < ? OR {table}.created_at = ? AND {table}.id < ?)"
            ));
        }
        sql.push_str(&format!(
            " ORDER BY {table}.created_at DESC, {table}.id DESC \n LIMIT ?"
        ));
        if self.offset > 0 {
            sql.push_str(" OFFSET ?");
        }
        sql
    }

    /// `count_active_project_tasks`'s `SELECT count(<table>.id)`.
    #[must_use]
    pub fn count_statement(&self) -> String {
        let table = self.table;
        let mut sql = format!("SELECT count({table}.id) AS count_1 \nFROM {table} \nWHERE ");
        self.push_filters(&mut sql, table);
        sql.push_str(&format!(" AND {table}.project_id = ?"));
        sql
    }

    /// The select's bound values in statement order.
    #[must_use]
    pub fn select_args(&self, source_ids: &[i64]) -> Vec<StatementArg> {
        let mut args = self.filter_args(source_ids);
        args.push(StatementArg::Int(self.project_id));
        let Some(limit) = self.limit else {
            return args;
        };
        if let Some((created_at, task_id)) = self.before {
            args.push(StatementArg::DateTime(created_at));
            args.push(StatementArg::DateTime(created_at));
            args.push(StatementArg::Int(task_id));
        }
        args.push(StatementArg::Int(limit));
        if self.offset > 0 {
            args.push(StatementArg::Int(self.offset));
        }
        args
    }

    /// The count's bound values in statement order.
    #[must_use]
    pub fn count_args(&self, source_ids: &[i64]) -> Vec<StatementArg> {
        let mut args = self.filter_args(source_ids);
        args.push(StatementArg::Int(self.project_id));
        args
    }

    fn filter_args(&self, source_ids: &[i64]) -> Vec<StatementArg> {
        let mut args: Vec<StatementArg> = source_ids
            .iter()
            .map(|source| StatementArg::Int(*source))
            .collect();
        if let Some(owner_user_id) = self.owner_user_id {
            args.push(StatementArg::Int(owner_user_id));
        }
        if let Some(origin) = self.client_origin {
            args.push(StatementArg::Str(origin.to_string()));
        }
        if let Some(title) = self.title {
            args.push(StatementArg::Str(escape_like_pattern(
                &title.to_lowercase(),
            )));
        }
        args
    }

    fn push_filters(&self, sql: &mut String, data: &str) {
        let table = self.table;
        if let Some(predicate) = self.source_predicate {
            sql.push_str(predicate);
            sql.push_str(" AND ");
        }
        let active = if self.include_pending_cleanup {
            "IN (1, 4)"
        } else {
            "= 1"
        };
        sql.push_str(&format!(
            "{table}.kind = 'Task' AND {table}.is_active {active} AND {}",
            active_task_status_predicate(data)
        ));
        if self.owner_user_id.is_some() {
            sql.push_str(&format!(" AND {table}.user_id = ?"));
        }
        if self.client_origin.is_some() {
            sql.push_str(&format!(" AND {table}.client_origin = ?"));
        }
        if self.title.is_some() {
            sql.push_str(" AND ");
            sql.push_str(&title_predicate(data));
        }
    }
}

/// One `ProjectTaskSummary` (`app.stores.tasks.interfaces`): the task list
/// fields with only the required JSON leaves. Each JSON leaf is `None` when the
/// column is SQL `NULL` or JSON `null`; a present leaf keeps its JSON value so
/// the projection applies the source's `or`/`str` fallbacks.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectTaskSummary {
    pub id: i64,
    pub name: String,
    pub project_id: i64,
    pub created_at: NaiveDateTime,
    pub updated_at: NaiveDateTime,
    pub title: Option<serde_json::Value>,
    pub device_id: Option<serde_json::Value>,
    pub is_group_chat: Option<serde_json::Value>,
    pub workspace_source: Option<serde_json::Value>,
    pub workspace_path: Option<serde_json::Value>,
    pub status: Option<serde_json::Value>,
    pub pending_cleanup: bool,
}

impl ProjectTaskSummary {
    /// Decode one row of `summary_projection`.
    pub fn from_row(row: &MysqlRow, table: &str) -> MysqlResult<Self> {
        Ok(Self {
            id: row.get_required(&format!("{table}_id"))?,
            name: row.get_required(&format!("{table}_name"))?,
            project_id: row.get_required(&format!("{table}_project_id"))?,
            created_at: row.get_required(&format!("{table}_created_at"))?,
            updated_at: row.get_required(&format!("{table}_updated_at"))?,
            title: json_leaf(row, "title")?,
            device_id: json_leaf(row, "device_id")?,
            is_group_chat: json_leaf(row, "is_group_chat")?,
            workspace_source: json_leaf(row, "workspace_source")?,
            workspace_path: json_leaf(row, "workspace_path")?,
            status: json_leaf(row, "status")?,
            pending_cleanup: row.get_required::<i64>("task_active_state")? == 4,
        })
    }
}

/// Decode one JSON-extract column: SQL `NULL` and JSON `null` both map to
/// `None`, matching SQLAlchemy's JSON result processing for
/// `query.with_entities(model.json[...])`.
fn json_leaf(row: &MysqlRow, alias: &str) -> MysqlResult<Option<serde_json::Value>> {
    Ok(row
        .get::<Json<serde_json::Value>>(alias)?
        .map(|value| value.0)
        .filter(|value| !value.is_null()))
}

/// `task_store.list_active_project_tasks` (summary projection).
#[async_trait]
pub trait TaskStoreProjectSummaries: Send + Sync {
    /// One page of the project's active tasks. `limit` is the caller's
    /// `limit + 1`; a deployment with several sources applies it after the
    /// merge, so the requested page plus one look-ahead row is returned.
    #[allow(clippy::too_many_arguments)]
    async fn list_active_project_task_summaries(
        &self,
        project_id: i64,
        owner_user_id: i64,
        client_origin: Option<&str>,
        before: Option<(NaiveDateTime, i64)>,
        title: Option<&str>,
        include_pending_cleanup: bool,
        skip: i64,
        limit: Option<i64>,
    ) -> MysqlResult<Vec<ProjectTaskSummary>>;
}

/// The single-source summary page of the base `tasks` table.
#[allow(clippy::too_many_arguments)]
async fn list_single_source<M: Mysql>(
    mysql: &M,
    project_id: i64,
    owner_user_id: i64,
    client_origin: Option<&str>,
    before: Option<(NaiveDateTime, i64)>,
    title: Option<&str>,
    include_pending_cleanup: bool,
    skip: i64,
    limit: Option<i64>,
) -> MysqlResult<Vec<ProjectTaskSummary>> {
    let query = ProjectTaskSummaryQuery {
        table: "tasks",
        source_predicate: None,
        client_origin,
        before,
        title,
        include_pending_cleanup,
        owner_user_id: Some(owner_user_id),
        project_id,
        limit,
        offset: skip,
    };
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(query.select_statement(), query.select_args(&[]))
        .await?;
    rows.iter()
        .map(|row| ProjectTaskSummary::from_row(row, "tasks"))
        .collect()
}

/// `count_active_project_tasks` on the base `tasks` table: one
/// `count(tasks.id)` read of the filtered source.
pub async fn count_active_project_task_summaries_read<M: Mysql>(
    mysql: &M,
    project_id: i64,
    owner_user_id: Option<i64>,
    client_origin: Option<&str>,
    title: Option<&str>,
    include_pending_cleanup: bool,
) -> MysqlResult<i64> {
    let query = ProjectTaskSummaryQuery {
        table: "tasks",
        source_predicate: None,
        client_origin,
        before: None,
        title,
        include_pending_cleanup,
        owner_user_id,
        project_id,
        limit: Some(0),
        offset: 0,
    };
    let rows: Vec<MysqlRow> = mysql
        .fetch_all(query.count_statement(), query.count_args(&[]))
        .await?;
    match rows.first() {
        Some(row) => row.get_required("count_1"),
        None => Ok(0),
    }
}

#[async_trait]
impl<M: Mysql> TaskStoreProjectSummaries for DefaultTaskStore<M> {
    #[allow(clippy::too_many_arguments)]
    async fn list_active_project_task_summaries(
        &self,
        project_id: i64,
        owner_user_id: i64,
        client_origin: Option<&str>,
        before: Option<(NaiveDateTime, i64)>,
        title: Option<&str>,
        include_pending_cleanup: bool,
        skip: i64,
        limit: Option<i64>,
    ) -> MysqlResult<Vec<ProjectTaskSummary>> {
        list_single_source(
            &self.mysql,
            project_id,
            owner_user_id,
            client_origin,
            before,
            title,
            include_pending_cleanup,
            skip,
            limit,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    fn datetime(value: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S").unwrap()
    }

    fn normalize(sql: &str) -> String {
        sql.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    fn int_arg(arg: &StatementArg) -> i64 {
        match arg {
            StatementArg::Int(value) => *value,
            other => panic!("expected an integer argument, got {other:?}"),
        }
    }

    fn str_arg(arg: &StatementArg) -> &str {
        match arg {
            StatementArg::Str(value) => value,
            other => panic!("expected a string argument, got {other:?}"),
        }
    }

    fn datetime_arg(arg: &StatementArg) -> NaiveDateTime {
        match arg {
            StatementArg::DateTime(value) => *value,
            other => panic!("expected a datetime argument, got {other:?}"),
        }
    }

    #[test]
    fn select_renders_the_recorded_summary_projection() {
        let query = ProjectTaskSummaryQuery {
            table: "tasks",
            source_predicate: Some(
                "tasks.user_id IN (?) AND NOT (EXISTS (SELECT * \nFROM tasks_0772 \nWHERE tasks_0772.id = tasks.id))",
            ),
            client_origin: Some("frontend"),
            before: None,
            title: None,
            include_pending_cleanup: false,
            owner_user_id: Some(1796),
            project_id: 2773,
            limit: Some(51),
            offset: 0,
        };
        let expected = "SELECT tasks.id AS tasks_id, task_data.name AS tasks_name, \
            task_data.project_id AS tasks_project_id, task_data.created_at AS tasks_created_at, \
            task_data.updated_at AS tasks_updated_at, task_data.is_active AS task_active_state, \
            JSON_EXTRACT(task_data.json, '$.\"spec\".\"title\"') AS title, \
            JSON_EXTRACT(task_data.json, '$.\"spec\".\"device_id\"') AS device_id, \
            JSON_EXTRACT(task_data.json, '$.\"spec\".\"is_group_chat\"') AS is_group_chat, \
            JSON_EXTRACT(task_data.json, '$.\"spec\".\"execution\".\"workspace\".\"source\"') \
            AS workspace_source, \
            JSON_EXTRACT(task_data.json, '$.\"spec\".\"execution\".\"workspace\".\"path\"') \
            AS workspace_path, \
            JSON_EXTRACT(task_data.json, '$.\"status\".\"status\"') AS status \
            FROM tasks STRAIGHT_JOIN tasks AS task_data ON task_data.id = tasks.id WHERE tasks.user_id IN (?) AND NOT (EXISTS (SELECT * \
            FROM tasks_0772 WHERE tasks_0772.id = tasks.id)) AND tasks.kind = 'Task' \
            AND tasks.is_active = 1 AND coalesce(CASE \
            JSON_EXTRACT(JSON_EXTRACT(task_data.json, '$.\"status\"'), '$.\"status\"') \
            WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(\
            JSON_EXTRACT(task_data.json, '$.\"status\"'), '$.\"status\"')) END, '') != 'DELETE' \
            AND tasks.user_id = ? AND tasks.client_origin = ? \
            AND tasks.project_id = ? ORDER BY tasks.created_at DESC, tasks.id DESC LIMIT ?";
        assert_eq!(normalize(&query.select_statement()), normalize(expected));
        assert_eq!(query.select_args(&[1796]).len(), 5);
    }

    #[test]
    fn count_renders_the_active_project_count() {
        let query = ProjectTaskSummaryQuery {
            table: "tasks",
            source_predicate: None,
            client_origin: Some("frontend"),
            before: None,
            title: None,
            include_pending_cleanup: false,
            owner_user_id: Some(74),
            project_id: 3092,
            limit: Some(0),
            offset: 0,
        };
        let sql = normalize(&query.count_statement());
        assert!(
            sql.starts_with(
                "SELECT count(tasks.id) AS count_1 FROM tasks WHERE tasks.kind = 'Task'"
            )
        );
        assert!(sql.ends_with(
            "AND tasks.user_id = ? AND tasks.client_origin = ? AND tasks.project_id = ?"
        ));
        assert_eq!(query.count_args(&[]).len(), 3);
        let including_pending = ProjectTaskSummaryQuery {
            include_pending_cleanup: true,
            ..query
        };
        assert!(
            including_pending
                .count_statement()
                .contains("tasks.is_active IN (1, 4)")
        );
        assert!(
            including_pending
                .select_statement()
                .contains("tasks.is_active IN (1, 4)")
        );
    }

    #[test]
    fn cursor_and_offset_render_their_predicates() {
        let query = ProjectTaskSummaryQuery {
            table: "tasks",
            source_predicate: None,
            client_origin: None,
            before: Some((datetime("2026-10-20 19:07:25"), 9)),
            title: Some("Ping An"),
            include_pending_cleanup: false,
            owner_user_id: Some(7),
            project_id: 3,
            limit: Some(11),
            offset: 4,
        };
        let sql = normalize(&query.select_statement());
        assert!(sql.contains(
            "AND (lower(coalesce(coalesce(nullif(CASE JSON_EXTRACT(task_data.json, \
             '$.\"spec\".\"title\"') WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(\
             JSON_EXTRACT(task_data.json, '$.\"spec\".\"title\"')) END, ''), task_data.name), '')) \
             LIKE concat('%', ?, '%') ESCAPE '/'"
        ));
        assert!(
            sql.contains("AND (tasks.created_at < ? OR tasks.created_at = ? AND tasks.id < ?)")
        );
        assert!(sql.ends_with("ORDER BY tasks.created_at DESC, tasks.id DESC LIMIT ? OFFSET ?"));
        // Statement order: owner, title pattern, project, before x3, limit,
        // offset.
        let args = query.select_args(&[]);
        assert_eq!(args.len(), 8);
        assert_eq!(int_arg(&args[0]), 7);
        assert_eq!(str_arg(&args[1]), "ping an");
        assert_eq!(int_arg(&args[2]), 3);
        assert_eq!(datetime_arg(&args[3]), datetime("2026-10-20 19:07:25"));
        assert_eq!(datetime_arg(&args[4]), datetime("2026-10-20 19:07:25"));
        assert_eq!(int_arg(&args[5]), 9);
        assert_eq!(int_arg(&args[6]), 11);
        assert_eq!(int_arg(&args[7]), 4);
    }

    #[test]
    fn like_pattern_escapes_wildcards_and_the_escape_character() {
        assert_eq!(escape_like_pattern("abc%_x/"), "abc/%/_x//");
        assert_eq!(escape_like_pattern("plain"), "plain");
    }

    #[tokio::test]
    async fn default_store_reads_one_summary_statement() {
        let mysql = KindQueryCapture::default();
        let store = DefaultTaskStore::new(mysql.clone());
        let rows = store
            .list_active_project_task_summaries(
                2773,
                1796,
                Some("frontend"),
                None,
                None,
                false,
                0,
                Some(51),
            )
            .await
            .unwrap();
        assert!(rows.is_empty());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].args, 4);
    }

    #[tokio::test]
    async fn default_store_counts_one_statement() {
        let mysql = KindQueryCapture::default();
        let count = count_active_project_task_summaries_read(
            &mysql,
            2773,
            Some(1796),
            Some("frontend"),
            None,
            false,
        )
        .await
        .unwrap();
        assert_eq!(count, 0);
        assert_eq!(mysql.queries().len(), 1);
    }
}
