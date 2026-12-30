// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Owner-only deletion previews and status at GET /api/projects/{project_id}/tasks.
use super::super::task_list::{ProjectTasksResponse, task_list_error};
use super::{
    Deletion, FastApiError, ProjectDeletionSource, ProjectsState, StatusCode, active_project_sql,
};
use brz_mysql::MysqlRow;
use serde_json::json;
use std::fmt::Write;
use wegent_backend_persistence::sql_support::quote_sql_literal;

const MAX_TASKS_PER_PROJECT_DELETION: usize = 10_000;
const MAX_TASK_DELETE_BATCH_SIZE: usize = 50;

#[derive(PartialEq, Eq)]
pub(crate) enum DeletionScope {
    Count,
    Ids,
    Status(Vec<i64>),
}

impl DeletionScope {
    pub(crate) fn parse(
        raw: Option<&str>,
        raw_ids: Vec<String>,
    ) -> Result<Option<Self>, FastApiError> {
        let task_ids = parse_task_ids(raw_ids)?;
        match raw {
            None => Ok(None),
            Some("count") => Ok(Some(Self::Count)),
            Some("ids") => Ok(Some(Self::Ids)),
            Some("status") if task_ids.is_empty() => Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Task IDs are required",
            )),
            Some("status") => Ok(Some(Self::Status(task_ids))),
            Some(input) => Err(FastApiError::validation(json!([{
                "type": "literal_error",
                "loc": ["query", "deletion_scope"],
                "msg": "Input should be 'count', 'ids' or 'status'",
                "input": input,
                "ctx": {"expected": "'count', 'ids' or 'status'"},
            }]))),
        }
    }
}

fn parse_task_ids(raw_ids: Vec<String>) -> Result<Vec<i64>, FastApiError> {
    if raw_ids.len() > MAX_TASK_DELETE_BATCH_SIZE {
        return Err(FastApiError::validation(json!([{
            "type": "too_long",
            "loc": ["query", "task_id"],
            "msg": format!("List should have at most {MAX_TASK_DELETE_BATCH_SIZE} items after validation, not {}", raw_ids.len()),
            "input": raw_ids,
            "ctx": {"field_type": "List", "max_length": MAX_TASK_DELETE_BATCH_SIZE, "actual_length": raw_ids.len()},
        }])));
    }
    raw_ids
        .into_iter()
        .enumerate()
        .map(|(index, raw)| {
            let validation = |kind, message| {
                FastApiError::validation(json!([{
                    "type": kind,
                    "loc": ["query", "task_id", index],
                    "msg": message,
                    "input": raw,
                }]))
            };
            match raw.trim().parse::<i64>() {
                Ok(id) if id > 0 => Ok(id),
                Ok(_) => Err(validation("greater_than", "Input should be greater than 0")),
                Err(_) => Err(validation(
                    "int_parsing",
                    "Input should be a positive 64-bit integer",
                )),
            }
        })
        .collect()
}

// The union is bounded as a whole. Reading the base and shard together
// gives both the same READ COMMITTED snapshot during migration.
fn bounded_query(
    projection: &str,
    deletion: &Deletion,
    sources: &[ProjectDeletionSource],
) -> String {
    let mut sql = format!("SELECT /*+ MAX_EXECUTION_TIME(10000) */ {projection} \nFROM (");
    for (index, source) in sources.iter().enumerate() {
        if index != 0 {
            sql.push_str(" UNION ALL ");
        }
        sql.push_str(&deletion.task_ids(source, "id"));
    }
    write!(
        sql,
        " \n LIMIT {}) AS anon_1",
        MAX_TASKS_PER_PROJECT_DELETION + 1
    )
    .unwrap();
    sql
}

fn status_query(deletion: &Deletion, sources: &[ProjectDeletionSource], ids: &[i64]) -> String {
    let id_list = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let origin = quote_sql_literal(&deletion.origin);
    let queries = sources
        .iter()
        .map(|source| {
            let table = &source.table;
            let mut sql = deletion.scoped_task_ids(source, "id");
            write!(
                sql,
                " AND {table}.is_active = 0 AND {table}.client_origin = {origin} AND {table}.id IN ({id_list})"
            )
            .unwrap();
            sql
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    format!("SELECT /*+ MAX_EXECUTION_TIME(10000) */ id FROM ({queries}) AS deleted")
}

pub(crate) async fn read(
    state: &ProjectsState,
    project: i64,
    owner: i64,
    origin: String,
    scope: DeletionScope,
) -> Result<ProjectTasksResponse, FastApiError> {
    let mysql = &state.mysql;
    let row: Option<MysqlRow> = mysql
        .fetch_optional(active_project_sql(project, owner, &origin), ())
        .await
        .map_err(task_list_error)?;
    if row.is_none() {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Project not found",
        ));
    }
    let deletion = Deletion {
        project,
        owner,
        origin,
    };
    let sources = state.task_store.project_deletion_sources(owner);
    match scope {
        DeletionScope::Count => {
            let sql = bounded_query("count(*) AS count_1", &deletion, &sources);
            let (count,): (i64,) = mysql.fetch_one(sql, ()).await.map_err(task_list_error)?;
            let mut has_pending_cleanup = false;
            for source in &sources {
                let pending: Option<MysqlRow> = mysql
                    .fetch_optional(deletion.remaining_tasks(source, true), ())
                    .await
                    .map_err(task_list_error)?;
                if pending.is_some() {
                    has_pending_cleanup = true;
                    break;
                }
            }
            Ok(ProjectTasksResponse::Count {
                count,
                has_pending_cleanup,
            })
        }
        DeletionScope::Ids => {
            let sql = bounded_query("anon_1.id", &deletion, &sources);
            let ids: Vec<(i64,)> = mysql.fetch_all(sql, ()).await.map_err(task_list_error)?;
            Ok(deletion_ids(ids))
        }
        DeletionScope::Status(task_ids) => {
            let sql = status_query(&deletion, &sources, &task_ids);
            let ids: Vec<(i64,)> = mysql.fetch_all(sql, ()).await.map_err(task_list_error)?;
            Ok(ProjectTasksResponse::Status {
                deleted_task_ids: ids.into_iter().map(|(id,)| id.to_string()).collect(),
            })
        }
    }
}

fn deletion_ids(mut ids: Vec<(i64,)>) -> ProjectTasksResponse {
    ids.sort_unstable();
    let has_more_tasks = ids.len() > MAX_TASKS_PER_PROJECT_DELETION;
    ids.truncate(MAX_TASKS_PER_PROJECT_DELETION);
    ProjectTasksResponse::Ids {
        count: ids.len(),
        task_ids: ids.into_iter().map(|(id,)| id.to_string()).collect(),
        has_more_tasks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_task_store::task_store_project_count::DetachMode;

    #[test]
    fn owner_shard_and_legacy_tasks_share_one_limit() {
        let deletion = Deletion {
            project: 12,
            owner: 7,
            origin: "wework".into(),
        };
        let sources = [
            ProjectDeletionSource {
                table: "tasks".into(),
                filter: Some("tasks.user_id IN (7) AND NOT (EXISTS (SELECT * FROM tasks_0007 WHERE tasks_0007.id = tasks.id))".into()),
                detach: DetachMode::Bulk,
            },
            ProjectDeletionSource {
                table: "tasks_0007".into(),
                filter: Some("tasks_0007.user_id IN (7)".into()),
                detach: DetachMode::Bulk,
            },
        ];
        let sql = bounded_query("count(*) AS count_1", &deletion, &sources);
        assert_eq!(sql.matches("LIMIT").count(), 1);
        assert!(sql.contains("AND NOT (EXISTS"));
        assert!(
            sql.contains("tasks.client_origin = 'wework' UNION ALL SELECT tasks_0007.id AS id")
        );
        assert!(sql.contains(
            "tasks_0007.user_id IN (7) AND tasks_0007.project_id = 12 AND tasks_0007.user_id = 7"
        ));
        assert!(sql.ends_with("LIMIT 10001) AS anon_1"));
        assert!(
            deletion
                .remaining_tasks(&sources[1], true)
                .ends_with("AND tasks_0007.is_active = 4 \n LIMIT 1")
        );
        let sql = status_query(&deletion, &sources, &[3, 20]);
        assert!(sql.contains("AND NOT (EXISTS"));
        for table in ["tasks", "tasks_0007"] {
            assert!(sql.contains(&format!(
                "{table}.project_id = 12 AND {table}.user_id = 7 AND {table}.kind = 'Task' AND {table}.is_active = 0 AND {table}.client_origin = 'wework' AND {table}.id IN (3, 20)"
            )));
        }
        assert!(!sql.contains(".json"));
    }

    #[test]
    fn status_task_ids_are_bounded_before_the_query() {
        let scope = DeletionScope::parse(Some("status"), vec!["3".into(), i64::MAX.to_string()]);
        assert!(matches!(scope, Ok(Some(DeletionScope::Status(ids))) if ids == [3, i64::MAX]));
        for ids in [
            vec![],
            vec!["0".into()],
            vec!["9223372036854775808".into()],
            vec!["1".into(); MAX_TASK_DELETE_BATCH_SIZE + 1],
        ] {
            assert_eq!(
                DeletionScope::parse(Some("status"), ids)
                    .err()
                    .unwrap()
                    .status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }

    #[test]
    fn ids_drop_the_largest_after_sorting_the_bounded_round() {
        let ids = (1..=10001).rev().map(|id| (id,)).collect();
        let body = serde_json::to_value(deletion_ids(ids)).unwrap();
        assert_eq!(body["count"], 10000);
        assert_eq!(body["task_ids"][0], "1");
        assert_eq!(body["task_ids"][9999], "10000");
        assert_eq!(body["has_more_tasks"], true);
    }
}
