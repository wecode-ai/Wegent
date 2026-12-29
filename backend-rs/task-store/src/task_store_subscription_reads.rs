// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bounded subscription status and executor-session reads.

use crate::task_store_statements::subtask_projection;
use serde_json::Value;
use wegent_backend_persistence::sql_support::{placeholders, quote_sql_literal};

/// Session recovery remains available even when chat history is disabled.
pub const SUBSCRIPTION_SESSION_LIMIT: i64 = 50;

const SESSION_START_LABEL: &str = "subscriptionSessionStartMessageId";

pub fn session_start_message_id(task: &Value) -> Option<i64> {
    task["metadata"]["labels"][SESSION_START_LABEL]
        .as_str()
        .and_then(|value| value.parse().ok())
        .filter(|id| *id > 0)
}

pub fn set_session_start_message_id(task: &mut Value, id: i64) {
    task["metadata"]["labels"][SESSION_START_LABEL] = Value::String(id.to_string());
}

/// Sort only the primary-key candidate, never the full result payload.
pub fn latest_assistant_statement(table: &str) -> String {
    format!(
        "SELECT {projection} FROM {table} \
         JOIN (SELECT id FROM {table} WHERE task_id = ? AND `role` = 'ASSISTANT' \
         ORDER BY message_id DESC, created_at DESC, id DESC LIMIT 1) AS latest \
         ON {table}.id = latest.id",
        projection = subtask_projection(table),
    )
}

/// Scalar membership check preserves the completion result fallback contract.
pub fn assistant_membership_statement(table: &str) -> String {
    format!(
        "SELECT id FROM {table} WHERE id = ? AND task_id = ? \
         AND `role` = 'ASSISTANT' LIMIT 1"
    )
}

fn json_truthy(result: &str, path: &str) -> String {
    let v = format!("json_extract({result}, '{path}')");
    let ty = format!("lower(json_type({v}))");
    format!(
        "CASE WHEN ({ty} = 'boolean') THEN json_unquote({v}) = 'true' WHEN ({ty} IN ('integer', 'double')) THEN {v} != 0 WHEN ({ty} = 'string') THEN length(json_unquote({v})) > 0 WHEN ({ty} IN ('object', 'array')) THEN json_length({v}) > 0 ELSE 0 END"
    )
}

/// Bound statement for callers that already checked the task owner.
pub fn recent_executor_sessions_statement(table: &str, bot_count: usize) -> String {
    let bots = placeholders(bot_count);
    sessions_sql(
        table,
        "?",
        None,
        (bot_count > 0).then_some(bots.as_str()),
        None,
    )
}

/// The base store scopes the read to tasks owned by the caller. A sharded
/// task uses a separate owner check, then selects from its own subtask table.
pub fn recent_executor_sessions_text(
    table: &str,
    task_id: i64,
    owner_filter: Option<i64>,
    bot_ids: impl Iterator<Item = String>,
    session_start: Option<i64>,
) -> String {
    let bots = bot_ids
        .map(|id| quote_sql_literal(&id))
        .collect::<Vec<_>>()
        .join(", ");
    sessions_sql(
        table,
        &task_id.to_string(),
        owner_filter,
        Some(&bots),
        session_start,
    )
}

/// Partition by the normalized Python session identity before limiting the
/// result. Missing botId falls back to bot_id, explicit null does not.
fn sessions_sql(
    table: &str,
    task_id: &str,
    owner_filter: Option<i64>,
    bots: Option<&str>,
    session_start: Option<i64>,
) -> String {
    let result = format!("{table}.result");
    let session = format!(r#"JSON_EXTRACT({result}, '$.\"executor_session\"')"#);
    let text = |key: &str| {
        let value = format!(r#"JSON_EXTRACT({session}, '$.\"{key}\"')"#);
        let string = format!("CASE {value} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({value}) END");
        format!(
            "CASE WHEN (lower(json_type(json_extract({result}, '$.executor_session.{key}'))) = 'boolean') THEN CASE WHEN ({string} = 'true') THEN 'True' ELSE 'False' END ELSE CAST({string} AS CHAR) END"
        )
    };
    let truth = |key: &str| json_truthy(&result, &format!("$.executor_session.{key}"));
    let identity = |camel: &str, legacy: &str| {
        format!(
            "CASE WHEN {} THEN {} WHEN {} THEN {} END",
            truth(camel),
            text(camel),
            truth(legacy),
            text(legacy)
        )
    };
    let agent = text("agent");
    let bot = format!(
        "CASE WHEN (lower(json_type(json_extract({result}, '$.executor_session.botId'))) IS NOT NULL) THEN {} ELSE {} END",
        text("botId"),
        text("bot_id")
    );
    let session_id = identity("sessionId", "session_id");
    let thread_id = identity("threadId", "thread_id");
    let owner = owner_filter.map_or_else(String::new, |user_id| {
        format!(" AND {table}.task_id IN (SELECT tasks.id \nFROM tasks \nWHERE tasks.user_id = {user_id})")
    });
    let filter = bots.map_or_else(String::new, |ids| {
        // An explicit empty list admits only unscoped sessions.
        let predicate = if ids.is_empty() {
            "IN (NULL) AND (1 != 1)".to_owned()
        } else {
            format!("IN ({ids})")
        };
        format!(" AND ({bot} IS NULL OR CAST({bot} AS CHAR) {predicate})")
    });
    let valid = truth("agent");
    let placement = session_start.map_or_else(String::new, |message| {
        format!(" AND {table}.message_id >= {message}")
    });
    let identifiers = ["sessionId", "session_id", "threadId", "thread_id"]
        .map(|key| format!("{} = 1", truth(key)))
        .join(" OR ");
    format!(
        "SELECT anon_1.session AS anon_1_session \nFROM (SELECT /*+ NO_MERGE(session_candidates) */ session, message_id, created_at, id, \
         row_number() OVER (PARTITION BY session_agent, session_bot, session_id, thread_id \
         ORDER BY message_id DESC, created_at DESC, id DESC) AS session_rank \
         FROM (SELECT {session} AS session, {table}.message_id AS message_id, {table}.created_at AS created_at, {table}.id AS id, \
         {agent} AS session_agent, {bot} AS session_bot, {session_id} AS session_id, {thread_id} AS thread_id \nFROM {table} \nWHERE {table}.task_id = {task_id} AND {table}.`role` = 'ASSISTANT'{owner}{placement}{filter} AND lower(json_type(json_extract({result}, '$'))) = 'object' AND lower(json_type(json_extract({result}, '$.executor_session'))) = 'object' AND {valid} = 1 AND ({identifiers})) AS session_candidates) AS anon_1 \nWHERE anon_1.session_rank = 1 ORDER BY anon_1.message_id DESC, anon_1.created_at DESC, anon_1.id DESC \n LIMIT {SUBSCRIPTION_SESSION_LIMIT}"
    )
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_subscription_checks_owner_in_the_ranked_read() {
        let sql = recent_executor_sessions_text(
            "subtasks",
            17,
            Some(8),
            std::iter::once("24".into()),
            None,
        );
        assert!(sql.contains("WHERE subtasks.task_id = 17 AND subtasks.`role` = 'ASSISTANT' AND subtasks.task_id IN (SELECT tasks.id \nFROM tasks \nWHERE tasks.user_id = 8) AND (CASE"));
        assert!(sql.contains("AS CHAR) IN ('24')) AND lower(json_type("));
        assert!(sql.ends_with("anon_1.id DESC \n LIMIT 50"));
        assert!(!sql.contains('?'));
    }

    #[test]
    fn prechecked_shards_still_filter_bots_when_the_list_is_empty() {
        let sql =
            recent_executor_sessions_text("subtasks_0123", 17, None, std::iter::empty(), Some(12));
        assert!(sql.contains("FROM subtasks_0123 \nWHERE subtasks_0123.task_id = 17"));
        assert!(!sql.contains("SELECT tasks.id"));
        assert!(sql.contains("AND subtasks_0123.message_id >= 12"));
        assert!(sql.contains("IS NULL OR CAST("));
        assert!(sql.contains("IN (NULL) AND (1 != 1))"));
    }

    #[test]
    fn bounded_queries_preserve_physical_tables_and_do_not_sort_full_results() {
        for table in ["subtasks", "subtasks_0001"] {
            let latest = latest_assistant_statement(table);
            assert!(latest.contains(&format!("JOIN (SELECT id FROM {table}")));
            assert!(latest.contains("DESC LIMIT 1) AS latest"));
            let sessions = recent_executor_sessions_statement(table, 1);
            assert!(sessions.starts_with("SELECT anon_1.session AS anon_1_session \nFROM ("));
            assert!(sessions.contains("ORDER BY anon_1.message_id DESC"));
            assert!(sessions.contains("row_number() OVER (PARTITION BY"));
            let ranking = sessions.split("FROM (SELECT JSON_EXTRACT").next().unwrap();
            assert!(ranking.contains("NO_MERGE(session_candidates)"));
            assert!(!ranking.contains("JSON_EXTRACT"));
            assert!(sessions.contains("WHERE anon_1.session_rank = 1"));
            assert!(sessions.contains("IN (?)"));
            assert!(!sessions.contains(&format!("{table}.result AS")));
            assert!(sessions.ends_with("LIMIT 50"));
            assert!(sessions.contains("'$.executor_session.session_id'"));
            assert!(sessions.contains("'$.executor_session.thread_id'"));
            assert!(assistant_membership_statement(table).ends_with("LIMIT 1"));
        }
    }

    #[test]
    fn session_identity_preserves_falsey_fallback_and_explicit_null_bots() {
        let sql = recent_executor_sessions_statement("subtasks", 1);
        assert!(sql.contains("IS NOT NULL) THEN CASE"));
        assert!(sql.contains("'$.executor_session.botId'"));
        assert!(sql.contains(" WHEN 'null' THEN NULL"));
        assert!(sql.contains("THEN 'True' ELSE 'False' END"));
        for key in ["sessionId", "session_id", "threadId", "thread_id"] {
            assert!(sql.contains(&json_truthy(
                "subtasks.result",
                &format!("$.executor_session.{key}")
            )));
        }
        assert!(!sql.contains("COALESCE("));
        assert!(!sql.contains("NULLIF("));
        assert!(sql.ends_with("LIMIT 50"));
    }
}
