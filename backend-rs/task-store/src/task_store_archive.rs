// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Archived task listing, including the SQLAlchemy count and offset page.

use crate::sql_support::quote_sql_literal;
use crate::task_store::{DefaultTaskStore, TASKS_TABLE, task_projection};
use async_trait::async_trait;
use brz_mysql::{Mysql, MysqlResult, MysqlRow};

#[async_trait]
pub trait TaskStoreArchive: Send + Sync {
    async fn list_archived_tasks(
        &self,
        user_id: i64,
        origin: &str,
        skip: i64,
        limit: i64,
    ) -> MysqlResult<(Vec<MysqlRow>, i64)>;

    /// `task_store.list_archived_task_ids` (`DELETE /api/tasks/archived`):
    /// every archived `Task` id owned by the caller, with no paging.
    async fn list_archived_task_ids(&self, user_id: i64, origin: &str) -> MysqlResult<Vec<i64>>;
}

fn archived_filter(table: &str, user_id: i64, origin: &str) -> String {
    format!(
        "{table}.user_id = {user_id} AND {table}.kind = 'Task' AND {table}.namespace != 'system' AND {table}.is_active = 3 AND {table}.client_origin = {}",
        quote_sql_literal(origin)
    )
}

pub fn archived_tasks_query(table: &str, user_id: i64, origin: &str) -> String {
    format!(
        "SELECT {} \nFROM {table} \nWHERE {}",
        task_projection(table),
        archived_filter(table, user_id, origin)
    )
}

pub fn archived_task_ids_query(table: &str, user_id: i64, origin: &str) -> String {
    format!(
        "SELECT {table}.id AS {table}_id \nFROM {table} \nWHERE {}",
        archived_filter(table, user_id, origin)
    )
}

#[async_trait]
impl<M: Mysql> TaskStoreArchive for DefaultTaskStore<M> {
    async fn list_archived_tasks(
        &self,
        user_id: i64,
        origin: &str,
        skip: i64,
        limit: i64,
    ) -> MysqlResult<(Vec<MysqlRow>, i64)> {
        let query = archived_tasks_query(TASKS_TABLE, user_id, origin);
        let count: MysqlRow = self
            .mysql
            .fetch_one(
                format!("SELECT count(*) AS count_1 \nFROM ({query}) AS anon_1"),
                (),
            )
            .await?;
        let total = count.get_at(0)?;
        let rows = self
            .mysql
            .fetch_all(
                format!("{query} ORDER BY tasks.updated_at DESC \n LIMIT {skip}, {limit}"),
                (),
            )
            .await?;
        Ok((rows, total))
    }

    async fn list_archived_task_ids(&self, user_id: i64, origin: &str) -> MysqlResult<Vec<i64>> {
        let rows: Vec<MysqlRow> = self
            .mysql
            .fetch_all(archived_task_ids_query(TASKS_TABLE, user_id, origin), ())
            .await?;
        rows.iter().map(|row| row.get_at(0)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value};

    fn id_row(id: i64) -> Row {
        vec![("tasks_id", Value::I64(id))]
    }

    /// `list_archived_task_ids` projects only the id and applies the archived
    /// owner/origin filter; it does not reuse the paged listing.
    #[tokio::test]
    async fn archived_task_ids_select_only_archived_owned_ids() {
        let db = MysqlRows::start_results(|_| (id_row(1), vec![id_row(1), id_row(2)])).await;
        let store = DefaultTaskStore::new(db.mysql.clone());
        assert_eq!(
            store.list_archived_task_ids(41, "wework").await.unwrap(),
            vec![1, 2]
        );
        let queries = db.queries();
        assert_eq!(queries.len(), 1, "{queries:?}");
        let sql = &queries[0];
        assert!(sql.contains("SELECT tasks.id AS tasks_id"), "{sql}");
        assert!(sql.contains("tasks.user_id = 41"), "{sql}");
        assert!(sql.contains("tasks.kind = 'Task'"), "{sql}");
        assert!(sql.contains("tasks.namespace != 'system'"), "{sql}");
        assert!(sql.contains("tasks.is_active = 3"), "{sql}");
        assert!(sql.contains("tasks.client_origin = 'wework'"), "{sql}");
    }
}
