// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bound each fork's narrow read before selecting a single global payload window.
use super::handler::{dependency_error, is_member};
use crate::TaskViewsState;
use crate::task_detail_api::repository::json_status_is_delete;
use brz_mysql::{Json, MysqlResult, MysqlRow};
use chrono::{DateTime, Datelike, NaiveDateTime};
use serde::Deserialize;
use wegent_http_compat::FastApiError;
use wegent_task_store::task_store::{
    MessageEditOwnership, active_task_projection_statement, edit_task_column,
    owner_matches_task_id_labeled_statement, task_by_id_labeled_refresh_statement,
};
use wegent_task_store::task_store_history::{HistoryCandidate, legacy_history_tables};

#[derive(Debug, Copy, Clone)]
pub(super) struct Cursor {
    message: i64,
    created: NaiveDateTime,
    id: i64,
}

pub(super) fn invalid(reason: &str) -> FastApiError {
    FastApiError::detail(brz_http_server::StatusCode::UNPROCESSABLE_ENTITY, reason)
}

impl Cursor {
    pub(super) fn parse(
        message: Option<i64>,
        created: Option<&str>,
        id: Option<&str>,
    ) -> Result<Option<Self>, FastApiError> {
        if created.is_none() && id.is_none() {
            return Ok(None);
        }
        let (Some(message), Some(raw), Some(raw_id)) = (message, created, id) else {
            return Err(invalid("Incomplete history cursor"));
        };
        let id = raw_id
            .trim()
            .parse::<i64>()
            .ok()
            .filter(|id| *id > 0)
            .ok_or_else(|| invalid("Invalid history subtask ID"))?;
        let created = DateTime::parse_from_rfc3339(raw)
            .map(|v| v.naive_utc())
            .or_else(|_| NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f"))
            .or_else(|_| NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S%.f"))
            .ok()
            .filter(|v| (1..=9999).contains(&v.year()))
            .ok_or_else(|| invalid("Invalid history timestamp"))?;
        Ok(Some(Self {
            message,
            created,
            id,
        }))
    }
}

struct Node {
    task_id: i64,
    owner: i64,
    cutoff: Option<i64>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fork {
    source_task_id: i64,
    after_message_id: i64,
}

async fn lineage(
    state: &TaskViewsState,
    task_id: i64,
    viewer: i32,
) -> Result<Vec<Node>, FastApiError> {
    let mut nodes = Vec::new();
    let (mut id, mut cutoff) = (task_id, None);
    for depth in 0..wegent_task_store::MAX_FORK_DEPTH {
        if nodes.iter().any(|n: &Node| n.task_id == id) {
            return Err(FastApiError::unhandled());
        }
        let tables = state
            .task_store
            .message_edit_tables(id)
            .await
            .map_err(dependency_error)?;
        let sql = if depth == 0 {
            active_task_projection_statement(&tables.tasks)
        } else {
            format!(
                "{} LIMIT 1",
                task_by_id_labeled_refresh_statement(&tables.tasks)
            )
        };
        let row: Option<MysqlRow> = state
            .mysql
            .fetch_optional(sql, (id,))
            .await
            .map_err(dependency_error)?;
        let missing = || FastApiError::not_found("Task not found");
        let row = row.ok_or_else(|| {
            if depth == 0 {
                missing()
            } else {
                FastApiError::unhandled()
            }
        })?;
        let owner = edit_task_column(&row, "user_id").map_err(dependency_error)?;
        let Json(payload) =
            edit_task_column::<Json<serde_json::Value>>(&row, "json").map_err(dependency_error)?;
        if depth == 0 && (json_status_is_delete(&payload) || !is_member(state, id, viewer).await?) {
            return Err(missing());
        }
        nodes.push(Node {
            task_id: id,
            owner,
            cutoff,
        });
        let Some(fork) = payload
            .pointer("/spec/fork")
            .and_then(|value| Fork::deserialize(value).ok())
        else {
            nodes.reverse();
            return Ok(nodes);
        };
        id = fork.source_task_id;
        cutoff = Some(fork.after_message_id);
    }
    Err(FastApiError::unhandled())
}

struct Window {
    node: Node,
    table: String,
    base_filter: bool,
}

impl Window {
    async fn resolve(state: &TaskViewsState, node: Node) -> MysqlResult<Option<Self>> {
        let id = node.task_id;
        let tables = if let Some(lookup) = state.task_store.task_lookup(id) {
            let Some(tables) =
                legacy_history_tables(&state.mysql, lookup(id, node.owner, true)).await?
            else {
                return Ok(None);
            };
            tables
        } else {
            let tables = state.task_store.message_edit_tables(id).await?;
            if matches!(tables.ownership, MessageEditOwnership::OwnershipProbe) {
                let found: Option<(i64,)> = state
                    .mysql
                    .fetch_optional(
                        owner_matches_task_id_labeled_statement(&tables.tasks),
                        (id, node.owner),
                    )
                    .await?;
                if found != Some((id,)) {
                    return Ok(None);
                }
            }
            tables
        };
        Ok(Some(Self {
            node,
            table: tables.subtasks,
            base_filter: matches!(tables.ownership, MessageEditOwnership::StatementFilter),
        }))
    }

    fn statement(&self, cursor: Cursor, limit: usize) -> String {
        let t = &self.table;
        let mut sql = format!(
            "SELECT {t}.id AS {t}_id, {t}.message_id AS {t}_message_id, {t}.created_at AS {t}_created_at FROM {t} WHERE {t}.task_id = {}",
            self.node.task_id
        );
        if self.base_filter {
            sql.push_str(&format!(
                " AND {t}.task_id IN (SELECT tasks.id FROM tasks WHERE tasks.user_id = {})",
                self.node.owner
            ));
        }
        if let Some(before) = self.node.cutoff.and_then(|v| v.checked_add(1)) {
            sql.push_str(&format!(" AND {t}.message_id < {before}"));
        }
        // A normalized datetime and integer keys are the only cursor values
        // rendered into SQL. Python omits the fraction for whole seconds.
        let Cursor {
            message,
            created,
            id,
        } = cursor;
        let stamp = if created.and_utc().timestamp_subsec_micros() == 0 {
            created.format("%Y-%m-%d %H:%M:%S")
        } else {
            created.format("%Y-%m-%d %H:%M:%S%.6f")
        };
        sql.push_str(&format!(
            " AND ({t}.message_id < {message} OR {t}.message_id = {message} AND ({t}.created_at < '{stamp}' OR {t}.created_at = '{stamp}' AND {t}.id < {id})) \
             AND {t}.status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'PENDING_CONFIRMATION') \
             ORDER BY {t}.message_id DESC, {t}.created_at DESC, {t}.id DESC LIMIT {limit}"
        ));
        sql
    }
}

pub(super) async fn select(
    state: &TaskViewsState,
    task_id: i64,
    viewer: i32,
    cursor: Cursor,
    limit: usize,
) -> Result<Vec<(String, i64)>, FastApiError> {
    let mut windows = Vec::new();
    for node in lineage(state, task_id, viewer).await? {
        if let Some(window) = Window::resolve(state, node)
            .await
            .map_err(dependency_error)?
        {
            windows.push(window);
        }
    }
    let mut candidates = Vec::new();
    for window in windows {
        let rows: Vec<(i64, Option<i64>, Option<NaiveDateTime>)> = state
            .mysql
            .fetch_all(window.statement(cursor, limit), ())
            .await
            .map_err(dependency_error)?;
        for (id, message_id, created_at) in rows {
            candidates.push((
                window.table.clone(),
                HistoryCandidate {
                    id,
                    message_id,
                    created_at,
                },
            ));
        }
    }
    Ok(selected(candidates, limit))
}

fn selected(mut candidates: Vec<(String, HistoryCandidate)>, limit: usize) -> Vec<(String, i64)> {
    candidates.sort_by_key(|(_, item)| item.key());
    let start = candidates.len().saturating_sub(limit);
    candidates
        .into_iter()
        .skip(start)
        .map(|(table, item)| (table, item.id))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_requires_the_full_cursor_but_message_only_is_an_ordinary_page() {
        assert!(Cursor::parse(Some(0), None, None).unwrap().is_none());
        let error = Cursor::parse(Some(1), None, Some("7")).unwrap_err();
        assert_eq!(error.detail_message(), Some("Incomplete history cursor"));
        assert!(Cursor::parse(None, Some("2026-09-01T00:00:00"), Some("7")).is_err());
        for id in ["0", "-1", "9223372036854775808"] {
            assert!(Cursor::parse(Some(1), Some("2026-09-01T00:00:00"), Some(id)).is_err());
        }
        assert!(Cursor::parse(Some(1), Some("0001-01-01T00:00:00+08:00"), Some("1")).is_err());
    }

    #[test]
    fn history_query_applies_parent_cutoff_utc_and_subtask_tie_break() {
        let cursor = Cursor::parse(Some(-2), Some("2026-09-01T00:10:00.004+08:00"), Some("4"))
            .unwrap()
            .unwrap();
        let window = Window {
            node: Node {
                task_id: 7,
                owner: 8,
                cutoff: Some(10),
            },
            table: "subtasks_001".to_owned(),
            base_filter: false,
        };
        let sql = window.statement(cursor, 11);
        assert!(sql.contains("message_id < 11 AND (subtasks_001.message_id < -2"));
        assert!(sql.contains("created_at = '2026-08-31 16:10:00.004000' AND subtasks_001.id < 4"));
        assert!(!sql.contains("user_id"));
        assert!(!sql.contains("'DELETE'"));
        assert!(sql.ends_with(
            "message_id DESC, subtasks_001.created_at DESC, subtasks_001.id DESC LIMIT 11"
        ));

        let base = Window {
            table: "subtasks".to_owned(),
            base_filter: true,
            ..window
        };
        let sql = base.statement(cursor, 1);
        assert!(
            sql.contains(
                "subtasks.task_id IN (SELECT tasks.id FROM tasks WHERE tasks.user_id = 8)"
            )
        );
    }

    #[test]
    fn global_selection_keeps_only_latest_rows_across_shards_in_ascending_order() {
        let candidate = |table: &str, id, message| {
            (
                table.to_owned(),
                HistoryCandidate {
                    id,
                    message_id: Some(message),
                    created_at: None,
                },
            )
        };
        let selected = selected(
            vec![
                candidate("a", 2, 1),
                candidate("a", 9, 2),
                candidate("b", 8, 2),
                candidate("b", 3, 4),
            ],
            3,
        );
        assert_eq!(
            selected,
            vec![("b".into(), 8), ("a".into(), 9), ("b".into(), 3)]
        );
    }
}
