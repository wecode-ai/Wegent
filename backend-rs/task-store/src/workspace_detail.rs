// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bounded fork history for the remote workspace reader.
use crate::task_store::TaskStore;
use crate::task_store_statements::{
    owner_matches_task_id_labeled_statement, subtask_projection, task_by_id_owned_labeled_statement,
};
use brz_mysql::{Mysql, MysqlResult, MysqlRow};

pub async fn owned_task(
    mysql: &impl Mysql,
    store: &dyn TaskStore,
    id: i64,
    owner: i64,
) -> MysqlResult<Option<MysqlRow>> {
    let tables = store.message_edit_tables(id).await?;
    mysql
        .fetch_optional(owned_statement(&tables.tasks, id, owner), ())
        .await
}

fn owned_statement(table: &str, id: i64, owner: i64) -> String {
    task_by_id_owned_labeled_statement(table)
        .replacen('?', &id.to_string(), 1)
        .replacen('?', &owner.to_string(), 1)
}

fn owner_guard(table: &str, id: i64, owner: i64) -> String {
    owner_matches_task_id_labeled_statement(table)
        .replacen('?', &id.to_string(), 1)
        .replacen('?', &owner.to_string(), 1)
}

pub async fn recent(
    mysql: &impl Mysql,
    store: &dyn TaskStore,
    id: i64,
    owner: i64,
    limit: usize,
) -> MysqlResult<Vec<MysqlRow>> {
    let tables = store.message_edit_tables(id).await?;
    let guard: Option<MysqlRow> = mysql
        .fetch_optional(owner_guard(&tables.tasks, id, owner), ())
        .await?;
    if guard.is_none() {
        return Ok(Vec::new());
    }
    let t = &tables.subtasks;
    let query = format!(
        "SELECT {t}.id AS {t}_id, {t}.message_id AS {t}_message_id, \
        {t}.created_at AS {t}_created_at FROM {t} WHERE {t}.task_id = {id} \
        ORDER BY {t}.message_id DESC, {t}.created_at DESC, {t}.id DESC LIMIT {limit}"
    );
    let rows: Vec<MysqlRow> = mysql.fetch_all(query, ()).await?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids = rows
        .iter()
        .rev()
        .map(|r| r.get_at::<i64>(0).map(|i| i.to_string()))
        .collect::<MysqlResult<Vec<_>>>()?
        .join(", ");
    let messages = mysql
        .fetch_all(
            format!(
                "SELECT {} FROM {t} WHERE {t}.id IN ({ids})",
                subtask_projection(t)
            ),
            (),
        )
        .await?;
    Ok(messages)
}

#[test]
fn history_guard_only_reads_the_owned_id() {
    for table in ["tasks", "tasks_0023"] {
        let guard = owner_guard(table, 24, 7)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(
            guard,
            format!(
                "SELECT {table}.id AS {table}_id FROM {table} WHERE {table}.id = 24 AND {table}.user_id = 7 LIMIT 1"
            )
        );
        assert!(owned_statement(table, 24, 7).contains(&format!("{table}.json AS {table}_json")));
    }
}
