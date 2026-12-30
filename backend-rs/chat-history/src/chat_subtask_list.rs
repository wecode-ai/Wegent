// SPDX-License-Identifier: Apache-2.0

//! History backtracking lists every visible turn, independent of compaction.
use crate::ChatHistoryState;
use crate::chat_history::parse_session_id;
use crate::chat_subtask_record::{RenderingRow, decode_column, rendered_units};
use brz_mysql::{Json, MysqlRow};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_http_compat::FastApiError;
use wegent_identity::internal_auth::http_error::HttpError;
use wegent_task_store::task_store_edit::{
    MessageEditOwnership, MessageEditTables, edit_task_column,
};
use wegent_task_store::task_store_history::legacy_history_tables;
use wegent_task_store::task_store_statements::{
    subtask_projection, task_by_id_labeled_refresh_statement,
};

const SUBSCRIPTION_LIMIT: i64 = 50;
const PREVIEW_CHARS: usize = 200;

#[derive(Deserialize, Default)]
struct ListQuery {
    offset: Option<i64>,
    limit: Option<i64>,
}

#[derive(Serialize)]
struct Summary {
    id: i64,
    role: String,
    status: String,
    char_count: usize,
    preview: String,
}

#[derive(Serialize)]
struct Page {
    session_id: String,
    subtasks: Vec<Summary>,
    total: i64,
    has_more: bool,
}

#[brz_http_server::get("/api/internal/chat/history/:session_id/subtasks")]
async fn list_history_subtasks(
    #[inject(state)] state: &ChatHistoryState,
    session_id: &str,
    #[auth] _service: wegent_identity::internal_auth::InternalService,
    query: brz_http_server::Query<ListQuery>,
) -> Result<Page, FastApiError> {
    list_page(state, session_id, &query)
        .await
        .map_err(FastApiError::from)
}

async fn list_page(
    state: &ChatHistoryState,
    session_id: &str,
    query: &ListQuery,
) -> Result<Page, HttpError> {
    let (kind, task_id) = parse_session_id(session_id)?;
    if kind != "task" {
        return Err(HttpError::bad_request(
            "Only task-based sessions are supported",
        ));
    }
    // Resolve both physical tables together, including legacy migrated tasks.
    let tables = state
        .task_store
        .message_edit_tables(task_id)
        .await
        .map_err(HttpError::internal)?;
    let task: MysqlRow = state
        .mysql
        .fetch_optional(
            format!(
                "{} LIMIT 1",
                task_by_id_labeled_refresh_statement(&tables.tasks)
            ),
            (task_id,),
        )
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(|| HttpError::not_found("Task not found"))?;
    let owner: i64 = edit_task_column(&task, "user_id").map_err(HttpError::internal)?;
    let active: i64 = edit_task_column(&task, "is_active").map_err(HttpError::internal)?;
    let document: Option<Json<Value>> =
        edit_task_column(&task, "json").map_err(HttpError::internal)?;
    let subscription = active == 2
        || document.is_some_and(|json| json.0["metadata"]["labels"]["type"] == "subscription");
    let window = Window::new(query, subscription);
    if matches!(tables.ownership, MessageEditOwnership::OwnershipProbe)
        && !state
            .task_store
            .task_owner_matches(task_id, owner)
            .await
            .map_err(HttpError::internal)?
    {
        return Ok(window.page(session_id, vec![], 0));
    }
    let tables = if let Some(lookup) = state.task_store.task_lookup(task_id) {
        let Some(checked) = legacy_history_tables(&state.mysql, lookup(task_id, owner, true))
            .await
            .map_err(HttpError::internal)?
        else {
            return Ok(window.page(session_id, vec![], 0));
        };
        checked
    } else {
        tables
    };
    let filter = visible_filter(&tables, task_id, owner);
    let table = &tables.subtasks;
    let (total,): (i64,) = state
        .mysql
        .fetch_one(
            format!("SELECT count({table}.id) AS count_1 FROM {table} WHERE {filter}"),
            (),
        )
        .await
        .map_err(HttpError::internal)?;
    let Some(statement) = window.statement(table, &filter) else {
        return Ok(window.page(session_id, vec![], total));
    };
    let rows: Vec<MysqlRow> = state
        .mysql
        .fetch_all(statement, ())
        .await
        .map_err(HttpError::internal)?;
    let mut summaries = Vec::with_capacity(rows.len());
    for row in rows {
        let id = decode_column(&row, "id")?;
        let key = if subscription {
            let message: Option<i64> = decode_column(&row, "message_id")?;
            let created: Option<chrono::NaiveDateTime> = decode_column(&row, "created_at")?;
            Some((message, created, id))
        } else {
            None
        };
        let rendering = RenderingRow::from_row(&row, id, decode_column(&row, "status")?)?;
        summaries.push((key, summary(rendering)));
    }
    if subscription {
        summaries.sort_unstable_by_key(|(key, _)| *key);
    }
    Ok(window.page(
        session_id,
        summaries.into_iter().map(|(_, s)| s).collect(),
        total,
    ))
}

fn visible_filter(tables: &MessageEditTables, task_id: i64, owner: i64) -> String {
    let t = &tables.subtasks;
    let mut filter = format!("{t}.task_id = {task_id}");
    if matches!(tables.ownership, MessageEditOwnership::StatementFilter) {
        let tasks = &tables.tasks;
        filter.push_str(&format!(
            " AND {t}.task_id IN (SELECT {tasks}.id FROM {tasks} WHERE {tasks}.user_id = {owner})"
        ));
    }
    format!("{filter} AND {t}.status != 'DELETE'")
}

struct Window {
    offset: i64,
    limit: Option<i64>,
    subscription: bool,
}

impl Window {
    fn new(query: &ListQuery, subscription: bool) -> Self {
        let limit = if subscription {
            Some(
                query
                    .limit
                    .unwrap_or(SUBSCRIPTION_LIMIT)
                    .clamp(0, SUBSCRIPTION_LIMIT),
            )
        } else {
            query.limit
        };
        Self {
            offset: query.offset.unwrap_or_default().max(0),
            limit,
            subscription,
        }
    }

    fn statement(&self, t: &str, filter: &str) -> Option<String> {
        if self.limit.is_some_and(|n| n <= 0) {
            return None;
        }
        let columns = subtask_projection(t);
        let limit = self
            .limit
            .map(|n| n.to_string())
            .unwrap_or_else(|| u64::MAX.to_string());
        let order = format!(
            "ORDER BY {t}.message_id ASC, {t}.created_at ASC, {t}.id ASC LIMIT {}, {limit}",
            self.offset
        );
        // Subscription pages sort only ids in SQL before hydrating large JSON payloads.
        Some(if self.subscription {
            format!(
                "SELECT {columns} FROM {t} INNER JOIN (SELECT {t}.id AS id FROM {t} WHERE {filter} {order}) AS anon_1 ON {t}.id = anon_1.id WHERE {filter}"
            )
        } else {
            format!("SELECT {columns} FROM {t} WHERE {filter} {order}")
        })
    }

    fn page(&self, session_id: &str, subtasks: Vec<Summary>, total: i64) -> Page {
        let has_more = self.offset.saturating_add(subtasks.len() as i64) < total;
        Page {
            session_id: session_id.to_owned(),
            subtasks,
            total,
            has_more,
        }
    }
}

fn summary(row: RenderingRow) -> Summary {
    let text = if row.role == "USER" {
        row.prompt.unwrap_or_default()
    } else if let Some(value) = row
        .result
        .as_ref()
        .and_then(|r| r.get("value"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        value.to_owned()
    } else {
        rendered_units(&row).into_iter().next().unwrap_or_default()
    };
    Summary {
        id: row.id,
        role: row.role.to_lowercase(),
        status: row.status,
        char_count: text.chars().count(),
        preview: text.chars().take(PREVIEW_CHARS).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn registered_internal_subtask_list() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, _)| *path == "/api/internal/chat/history/:session_id/subtasks")
        );
    }

    #[test]
    fn summaries_prefer_the_user_prompt_or_assistant_final_text() {
        let result = json!({"value":"final", "blocks":[{"type":"text","content":"draft"}]});
        let row = RenderingRow {
            id: 1,
            role: "USER".into(),
            status: "COMPLETED".into(),
            prompt: Some("中".repeat(203)),
            result: Some(result),
        };
        let user = summary(row.clone());
        assert_eq!(user.char_count, 203);
        assert_eq!(user.preview, "中".repeat(200));
        let assistant = RenderingRow {
            role: "ASSISTANT".into(),
            ..row
        };
        assert_eq!(summary(assistant.clone()).preview, "final");
        let fallback = summary(RenderingRow {
            result: Some(json!({"blocks":[{"type":"text","content":"draft"}]})),
            ..assistant
        });
        assert_eq!(fallback.preview, "draft");
        assert_eq!(fallback.role, "assistant");
    }

    #[test]
    fn page_counts_visible_turns_even_with_zero_limit() {
        let query = ListQuery {
            limit: Some(0),
            offset: Some(-1),
        };
        let window = Window::new(&query, false);
        assert!(window.statement("subtasks", "filter").is_none());
        assert_eq!(window.offset, 0);
        assert!(window.page("task-1", vec![], 1).has_more);
    }

    #[test]
    fn migrated_subscription_page_uses_the_verified_shard_for_both_filters() {
        let tables = MessageEditTables {
            tasks: "tasks_0007".into(),
            subtasks: "subtasks_0007".into(),
            ownership: MessageEditOwnership::OwnershipProbe,
        };
        let filter = visible_filter(&tables, 42, 7);
        assert_eq!(
            filter,
            "subtasks_0007.task_id = 42 AND subtasks_0007.status != 'DELETE'"
        );
        let sql = Window::new(&ListQuery::default(), true)
            .statement(&tables.subtasks, &filter)
            .unwrap();
        assert_eq!(sql.matches(&filter).count(), 2);
        assert!(sql.contains("LIMIT 0, 50)"));
    }

    #[test]
    fn subscription_bounds_payload_sort_and_ordinary_pages_do_not_cap() {
        let tables = MessageEditTables {
            tasks: "tasks".into(),
            subtasks: "subtasks".into(),
            ownership: MessageEditOwnership::StatementFilter,
        };
        let filter = visible_filter(&tables, 42, 7);
        assert!(filter.contains("tasks.user_id = 7"));
        assert!(filter.ends_with("subtasks.status != 'DELETE'"));
        let query = ListQuery {
            limit: Some(120),
            offset: Some(9),
        };
        let ordinary = Window::new(&query, false)
            .statement("subtasks", &filter)
            .unwrap();
        assert!(
            ordinary
                .ends_with("message_id ASC, subtasks.created_at ASC, subtasks.id ASC LIMIT 9, 120")
        );
        let bounded = Window::new(&query, true)
            .statement("subtasks", &filter)
            .unwrap();
        assert!(bounded.contains("INNER JOIN (SELECT subtasks.id AS id"));
        assert!(bounded.contains("LIMIT 9, 50)"));
        assert_eq!(Window::new(&ListQuery::default(), true).limit, Some(50));
    }
}
