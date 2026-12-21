// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Owner-only deletion previews at GET /api/projects/{project_id}/tasks.
use super::super::task_list::{ProjectTasksResponse, task_list_error};
use super::{
    Deletion, FastApiError, ProjectDeletionSource, ProjectsState, StatusCode, active_project_sql,
};
use brz_mysql::MysqlRow;
use serde_json::json;
use std::fmt::Write;

const MAX_TASKS_PER_PROJECT_DELETION: usize = 10_000;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeletionScope {
    Count,
    Ids,
}

impl DeletionScope {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Option<Self>, FastApiError> {
        match raw {
            None => Ok(None),
            Some("count") => Ok(Some(Self::Count)),
            Some("ids") => Ok(Some(Self::Ids)),
            Some(input) => Err(FastApiError::validation(json!([{
                "type": "literal_error",
                "loc": ["query", "deletion_scope"],
                "msg": "Input should be 'count' or 'ids'",
                "input": input,
                "ctx": {"expected": "'count' or 'ids'"},
            }]))),
        }
    }
}

// The union is bounded as a whole. Reading the base and shard together
// gives both the same READ COMMITTED snapshot during migration.
fn bounded_query(
    scope: DeletionScope,
    deletion: &Deletion,
    sources: &[ProjectDeletionSource],
) -> String {
    let projection = match scope {
        DeletionScope::Count => "count(*) AS count_1",
        DeletionScope::Ids => "anon_1.id",
    };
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
    let sql = bounded_query(scope, &deletion, &sources);
    match scope {
        DeletionScope::Count => {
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
            let ids: Vec<(i64,)> = mysql.fetch_all(sql, ()).await.map_err(task_list_error)?;
            Ok(deletion_ids(ids))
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
        let sql = bounded_query(DeletionScope::Count, &deletion, &sources);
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
