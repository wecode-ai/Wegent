// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! My Work stores only pointers to external issues. Load execution actors for
//! the page, then fetch current issues once per project in first-seen order.

use super::{
    FastApiError, HttpError, LoopItemResponse, ProjectState, SessionUser, TaskItemFullRow,
};
use crate::{
    board_snapshot::repository::{BoardSnapshotRepository, has_permission},
    cloud_projects::LOOP_ITEMS_COLUMNS,
    loop_item_executions::queue_targets::execution_columns,
    loop_item_pages::{projection::visible_issue_response, selected_issues},
    loop_tasks::{
        item_response::{execution_human_waiting_since, execution_processing_actor},
        loop_repository::{ExecutionFullRow, split_external_item_id},
    },
};
use brz_collections::BrzHashSet;
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};
use serde_json::json;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_python_compat::py_str_set_order::PyStrSetOrder;
use wegent_resource_store::kind_rows::KIND_COLUMNS;

type Pointer = (usize, TaskItemFullRow);

pub(super) fn is_pointer(task: &TaskItemFullRow) -> bool {
    task.metadata().is_some_and(|metadata| {
        [&metadata.external_index, &metadata.external_shadow]
            .into_iter()
            .any(|flag| flag.as_ref().and_then(|v| v.as_bool()) == Some(true))
    })
}

pub(super) async fn project(
    state: &ProjectState,
    http: &brz_http::RequestHttp<'_>,
    user: &SessionUser,
    pointers: Vec<Pointer>,
    views: &mut [Option<LoopItemResponse>],
) -> Result<(), FastApiError> {
    if pointers.is_empty() {
        return Ok(());
    }
    let resources = Resources::load(
        &state.mysql,
        pointers.iter().map(|(_, item)| item.id.as_str()),
    )
    .await
    .map_err(HttpError::internal)?;
    let mut groups: Vec<(String, Vec<Pointer>)> = Vec::new();
    for (pos, item) in pointers {
        if let Some((_, rows)) = groups
            .iter_mut()
            .find(|(id, _)| id == &item.cloud_project_id)
        {
            rows.push((pos, item));
        } else {
            groups.push((item.cloud_project_id.clone(), vec![(pos, item)]));
        }
    }
    let mut positions = Vec::new();
    let mut items = Vec::new();
    for (project_id, batch) in groups {
        // A failed provider or revoked project drops only that project's views.
        let Ok(projected) = get_many(state, http, user, &project_id, &batch).await else {
            tracing::warn!(%project_id, "skipping unavailable external project");
            continue;
        };
        for mut view in projected {
            let Some((position, item)) = batch.iter().find(|(_, item)| item.id == view.id) else {
                continue;
            };
            view.assignment_history = item
                .metadata()
                .and_then(|m| m.assignment_history.as_ref())
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            view.status_history.clear();
            resources.overlay(&mut view);
            // Invitation-only reads already loaded the shadow and cannot execute.
            if view.invited_only {
                views[*position] = Some(view);
                continue;
            }
            positions.push(*position);
            items.push(view);
        }
    }
    crate::loop_tasks::enrich_external_list(&state.mysql, &mut items)
        .await
        .map_err(HttpError::internal)?;
    for (position, view) in positions.into_iter().zip(items) {
        views[position] = Some(view);
    }
    Ok(())
}

fn selected_numbers<'a>(key: &str, ids: impl Iterator<Item = &'a str>) -> Vec<i64> {
    let mut numbers = Vec::new();
    for id in ids {
        if let Some((prefix, n)) = split_external_item_id(id)
            && prefix == key
            && !numbers.contains(&n)
        {
            numbers.push(n);
        }
    }
    numbers
}

async fn get_many(
    state: &ProjectState,
    http: &brz_http::RequestHttp<'_>,
    user: &SessionUser,
    project_id: &str,
    batch: &[Pointer],
) -> Result<Vec<LoopItemResponse>, FastApiError> {
    let project_number = project_id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    // The list already loaded the project entity. Recheck the viewer's grants
    // and their sources without issuing a second entity lookup.
    let access = BoardSnapshotRepository::new(&state.mysql)
        .work_item_project_role(project_number, user.id)
        .await
        .map_err(HttpError::internal)?;
    let Some(access) = access else {
        let repo = crate::loop_tasks::loop_repository::LoopItemRepository::new(&state.mysql);
        let reads = state.external_issue_reads(http);
        let mut items = Vec::new();
        for (_, task) in batch {
            let Some(project) = repo
                .find_external_project(&task.id)
                .await
                .map_err(HttpError::internal)?
            else {
                continue;
            };
            if project.id == project_id
                && let Ok(view) =
                    crate::loop_tasks::external_item(&reads, &project, &task.id, &user.0, true)
                        .await
            {
                items.push(view);
            }
        }
        return Ok(items);
    };
    if !has_permission(&access.role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let key = access.project.project_key.as_deref().unwrap_or_default();
    let numbers = selected_numbers(key, batch.iter().map(|(_, item)| item.id.as_str()));
    let issues = selected_issues(http, &state.jwt_key, &access.project, &numbers).await?;
    let mut result = Vec::new();
    for issue in issues {
        if !numbers.contains(&issue.number()) {
            continue;
        }
        // Project the visible issue now. Read shadow data once across all providers.
        let view = visible_issue_response(
            &state.mysql,
            &access.project,
            &access.role,
            (user.id, &user.user_name),
            &issue,
            false,
            true,
        )
        .await
        .map_err(HttpError::internal)?;
        if view.can_view_detail() {
            result.push(view.into_loop_items());
        }
    }
    Ok(result)
}

#[derive(FromMysqlRow)]
struct Agent {
    loop_items_id: String,
    loop_items_title: Option<String>,
    loop_items_name: Option<String>,
}

#[derive(FromMysqlRow)]
struct Team {
    kinds_id: i64,
    kinds_name: String,
}

/// The prefetch provides the actor/waiting fields. The per-issue execution
/// query in the provider projection still supplies the issue's current version.
struct Resources {
    executions: Vec<ExecutionFullRow>,
    agents: Vec<Agent>,
    teams: Vec<Team>,
}

fn quoted_ids(ids: Vec<String>) -> String {
    ids.iter()
        .map(|v| quote_sql_literal(v))
        .collect::<Vec<_>>()
        .join(", ")
}

impl Resources {
    async fn load<'a>(mysql: &impl Mysql, ids: impl Iterator<Item = &'a str>) -> MysqlResult<Self> {
        let ids = quoted_ids(PyStrSetOrder::from_values(ids).order());
        let columns = execution_columns();
        let rows: Vec<ExecutionFullRow> = mysql
            .fetch_all(
                format!(
                    "SELECT {columns} \nFROM loop_item_executions \n\
                 WHERE loop_item_executions.loop_item_id IN ({ids}) \
                 ORDER BY loop_item_executions.id DESC"
                ),
                (),
            )
            .await?;
        let mut executions: Vec<ExecutionFullRow> = Vec::new();
        let mut agent_ids = PyStrSetOrder::new();
        let mut team_ids = BrzHashSet::<i64>::new();
        for run in rows {
            if executions
                .iter()
                .any(|r| r.loop_item_id == run.loop_item_id)
            {
                continue;
            }
            if let Some(id) = run.agent_id.as_deref().filter(|id| !id.is_empty()) {
                agent_ids.add(id);
            }
            if let Some(id) = run.team_id.filter(|id| *id != 0) {
                team_ids.insert(id);
            }
            executions.push(run);
        }
        let agent_ids = quoted_ids(agent_ids.order());
        let agents = if agent_ids.is_empty() {
            vec![]
        } else {
            mysql.fetch_all(
                format!(
                    "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
                     WHERE loop_items.id IN ({agent_ids}) AND loop_items.resource_type IN ('chat_agent')"
                ),
                (),
            ).await?
        };
        let team_ids = team_ids
            .into_iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(", ");
        let teams = if team_ids.is_empty() {
            vec![]
        } else {
            mysql
                .fetch_all(
                    format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id IN ({team_ids})"),
                    (),
                )
                .await?
        };
        Ok(Self {
            executions,
            agents,
            teams,
        })
    }

    fn overlay(&self, view: &mut LoopItemResponse) {
        let Some(run) = self
            .executions
            .iter()
            .find(|r| r.loop_item_id.as_deref() == Some(view.id.as_str()))
        else {
            return;
        };
        let team = self.teams.iter().find(|t| Some(t.kinds_id) == run.team_id);
        let name = if run.executor_type() == "wegent_team"
            && let Some(team) = team
        {
            Some(&team.kinds_name)
        } else {
            self.agents
                .iter()
                .find(|a| run.agent_id.as_ref() == Some(&a.loop_items_id))
                .and_then(|a| {
                    a.loop_items_title
                        .as_ref()
                        .filter(|s| !s.is_empty())
                        .or(a.loop_items_name.as_ref())
                })
        };
        let ai_state = json!({"agent_name":name});
        view.processing_actor = execution_processing_actor(run, Some(&ai_state));
        view.human_waiting_since = execution_human_waiting_since(run);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn issue_numbers_are_deduplicated_in_pointer_order() {
        let ids = ["A-B-9", "A-B-2", "X-8", "A-B-9", "A-B-x", "A-B-7"];
        assert_eq!(selected_numbers("A-B", ids.into_iter()), [9, 2, 7]);
    }
    #[tokio::test]
    async fn prefetch_uses_full_execution_rows_and_skips_empty_resources() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        Resources::load(&mysql, ["X-1", "X-1"].into_iter())
            .await
            .unwrap();
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].sql.contains(
            "loop_item_executions.next_dispatch_at AS loop_item_executions_next_dispatch_at"
        ));
        assert!(queries[0].sql.ends_with(
            "loop_item_executions.loop_item_id IN ('X-1') ORDER BY loop_item_executions.id DESC"
        ));
    }
}
