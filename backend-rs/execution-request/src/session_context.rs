// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `TaskRequestBuilder._build_session_context`
//! (`app/services/execution/request_builder.py:695-735`): the persisted
//! executor sessions and legacy session bindings an execution request carries.
//!
//! Subscription recovery selects one row per session. Base-table reads check
//! ownership inside the ranked query. Routed shards check ownership first.
use brz_mysql::{Json, Mysql, MysqlResult, MysqlRow};
use serde_json::{Map, Value};

use wegent_backend_persistence::task_routing::ByTaskId;
use wegent_task_store::task_store::subtask_column_index;
use wegent_task_store::task_store_statements::{
    SUBTASKS_TABLE, assistant_subtasks_by_task_statement, distinct_subtask_owners_statement,
    owner_matches_task_id_labeled_statement, owner_matches_task_id_statement,
};
use wegent_task_store::task_store_subscription_reads::{
    recent_executor_sessions_text, session_start_message_id,
};
use wegent_task_store::task_store_tables::TableTemplates;

/// One `_build_session_context` call's inputs.
pub(crate) struct SessionContextInput<'a> {
    pub task_id: i64,
    /// `task.user_id`: the Task row's owner. The create flow only resolves
    /// tasks it owns, so it passes the request user id.
    pub task_user_id: i64,
    /// `user.id`: the authenticated request user.
    pub user_id: i64,
    /// `bot_config` entries (the resolved Bot configs of the request).
    pub bot_configs: &'a [Value],
    /// The Task CRD JSON (`spec.fork.runtime.sessions`).
    pub task_json: &'a Value,
    /// `subtask.executor_deleted_at`.
    pub executor_deleted: bool,
    /// The source builder's `new_session` argument.
    pub new_session: bool,
    /// Whether an execution may fall back to a new native session when this
    /// task has no authenticated prior session evidence.
    pub allow_new_session_fallback: bool,
    /// Subscription recovery has its own cap, independent of chat history.
    pub is_subscription: bool,
    /// New-format task IDs use the sharded store's separate owner check.
    pub subscription_owner_probe: bool,
    /// The deployment's physical table templates (`{{tasks}}` when the
    /// deployment shards them); the statements render against these, exactly
    /// like the completion path's `Tables`.
    pub table_templates: TableTemplates,
}

/// `_build_session_context`: `(inherited_sessions, legacy_session_bindings)`.
///
/// `needs_bindings` gates the persisted listing together with the executor
/// deletion flag; a request that needs neither issues no read at all.
pub(crate) async fn build<M: Mysql>(
    mysql: &M,
    input: &SessionContextInput<'_>,
) -> MysqlResult<(Vec<Value>, Vec<Value>)> {
    let persisted = if needs_bindings(input) || input.executor_deleted {
        persisted_sessions(mysql, input).await?
    } else {
        Vec::new()
    };
    Ok(context_from(input, persisted))
}

/// The `needs_bindings` predicate: no new session, the request user owns the
/// task, and a coding shell is configured.
pub(crate) fn needs_bindings(input: &SessionContextInput<'_>) -> bool {
    !input.new_session
        && input.task_user_id == input.user_id
        && input.bot_configs.iter().any(is_coding_shell_config)
}

/// A continuation without an authenticated prior session must not ask the
/// executor to resume an unproven remembered session. The caller can safely
/// start a new native conversation instead.
pub(crate) fn should_start_new_session(
    input: &SessionContextInput<'_>,
    inherited_sessions: &[Value],
    legacy_session_bindings: &[Value],
) -> bool {
    input.allow_new_session_fallback
        && needs_bindings(input)
        && legacy_session_bindings.is_empty()
        && !inherited_sessions.iter().any(|session| {
            input
                .bot_configs
                .iter()
                .any(|bot| session_matches_coding_bot(session, bot, true))
        })
}

/// The pure half of `_build_session_context`: the listing's persisted
/// sessions in, `(inherited_sessions, legacy_session_bindings)` out.
pub(crate) fn context_from(
    input: &SessionContextInput<'_>,
    persisted: Vec<Value>,
) -> (Vec<Value>, Vec<Value>) {
    let fork_sessions = fork_sessions(input.task_json);
    // `persisted if executor_deleted else []`: the persisted sessions only
    // join the inherited list once the previous executor is gone.
    let inherited = if input.executor_deleted {
        merge_inherited_sessions(&[fork_sessions.as_slice(), persisted.as_slice()])
    } else {
        merge_inherited_sessions(&[fork_sessions.as_slice()])
    };
    let bindings = if needs_bindings(input) {
        legacy_session_bindings(input.task_id, input.user_id, input.bot_configs, &persisted)
    } else {
        Vec::new()
    };
    (inherited, bindings)
}

/// `_extract_task_fork_runtime`: `spec.fork.runtime` when it is an object.
pub(crate) fn fork_runtime(task_json: &Value) -> Option<Value> {
    effective_fork_runtime(task_json).cloned()
}

fn effective_fork_runtime(task_json: &Value) -> Option<&Value> {
    // A placement change leaves fork metadata intact for history and workspace
    // archive readers. Execution must not restore the old device's runtime.
    if session_start_message_id(task_json).is_some() {
        return None;
    }
    task_json
        .pointer("/spec/fork/runtime")
        .filter(|runtime| runtime.is_object())
}

#[cfg(test)]
#[test]
fn subscription_switch_keeps_the_fork_but_does_not_restore_its_runtime() {
    let mut task = serde_json::json!({
        "metadata": {"labels": {}},
        "spec": {"fork": {
            "sourceTaskId": 5, "afterMessageId": 8,
            "runtime": {"sessions": [{"sessionId": "old"}]}
        }}
    });
    assert!(fork_runtime(&task).is_some());
    assert_eq!(fork_sessions(&task).len(), 1);
    wegent_task_store::task_store_subscription_reads::set_session_start_message_id(&mut task, 15);
    assert!(fork_runtime(&task).is_none());
    assert!(fork_sessions(&task).is_empty());
    assert_eq!(
        task["spec"]["fork"]["runtime"]["sessions"][0]["sessionId"],
        "old"
    );
}

/// `_extract_inherited_sessions`: `spec.fork.runtime.sessions` objects.
fn fork_sessions(task_json: &Value) -> Vec<Value> {
    effective_fork_runtime(task_json)
        .and_then(|runtime| runtime.get("sessions"))
        .and_then(Value::as_array)
        .map(|sessions| {
            sessions
                .iter()
                .filter(|session| session.is_object())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// `config.get("shell_type") in {"Codex", "ClaudeCode"}`.
fn is_coding_shell_config(config: &Value) -> bool {
    matches!(
        config.get("shell_type").and_then(Value::as_str),
        Some("Codex" | "ClaudeCode")
    )
}

/// `subtask_store.list_assistant_by_task(..., owner_user_id=user.id)`: the
/// owner guard, then the task's ASSISTANT subtasks in message order.
async fn persisted_sessions<M: Mysql>(
    mysql: &M,
    input: &SessionContextInput<'_>,
) -> MysqlResult<Vec<Value>> {
    let task_id = input.task_id;
    // The deployment's routing renders `{{tasks}}` / `{{subtasks}}` to the
    // task's shard, exactly like the completion path's `Tables`.
    let routed = mysql.route(ByTaskId(task_id as u64));
    let subscription = input.is_subscription
        || input
            .task_json
            .pointer("/metadata/labels/type")
            .and_then(Value::as_str)
            == Some("subscription");
    if subscription {
        return subscription_sessions(&routed, input).await;
    }
    let guard_query = { owner_matches_task_id_statement(input.table_templates.tasks) };
    let guard: Option<MysqlRow> = {
        routed
            .fetch_optional(&guard_query, (task_id, input.user_id))
            .await?
    };
    if guard.is_none() {
        return Ok(Vec::new());
    }
    let table = input.table_templates.subtasks;
    let rows: Vec<MysqlRow> = {
        let rows = routed
            .fetch_all(assistant_subtasks_by_task_statement(table), (task_id,))
            .await?;
        wegent_task_store::task_store_listing::order_assistant_subtasks(rows)?
    };
    // `_extract_persisted_sessions`: newest first (`reversed`), one
    // `result.executor_session` per subtask.
    let mut sessions = Vec::new();
    for row in rows.iter().rev() {
        let Some(result) = row_json(row, "result") else {
            continue;
        };
        if !result.is_object() {
            continue;
        }
        if let Some(session) = normalize_executor_session(result.get("executor_session")) {
            sessions.push(session);
        }
    }
    Ok(merge_inherited_sessions(&[sessions.as_slice()]))
}

/// The base store delegates to SQLAlchemy's owner-filtered listing. New
/// task IDs use the routed subtask table after the store's owner probe.
async fn subscription_sessions<M: Mysql>(
    routed: &M,
    input: &SessionContextInput<'_>,
) -> MysqlResult<Vec<Value>> {
    let (table, owner_filter) = if input.subscription_owner_probe {
        if !subscription_owner_matches(routed, input).await? {
            return Ok(Vec::new());
        }
        (input.table_templates.subtasks, None)
    } else {
        (SUBTASKS_TABLE, Some(input.user_id))
    };
    let bot_ids = input
        .bot_configs
        .iter()
        .filter_map(|bot| bot.get("id"))
        .filter(|id| is_truthy(id))
        .map(wegent_python_compat::json_compat::python_str);
    let sql = recent_executor_sessions_text(
        table,
        input.task_id,
        owner_filter,
        bot_ids,
        session_start_message_id(input.task_json),
    );
    let rows: Vec<MysqlRow> = routed.fetch_all(sql, ()).await?;
    let mut sessions = Vec::with_capacity(rows.len());
    for row in rows {
        let session = row.get::<Json<Value>>("anon_1_session")?;
        if let Some(normalized) = normalize_executor_session(session.as_ref().map(|s| &s.0)) {
            sessions.push(normalized);
        }
    }
    Ok(merge_inherited_sessions(&[&sessions]))
}

/// A missing task row can still be authorized by a single matching subtask
/// owner, mirroring ShardedSubtaskStore._owner_matches_task_id.
async fn subscription_owner_matches<M: Mysql>(
    routed: &M,
    input: &SessionContextInput<'_>,
) -> MysqlResult<bool> {
    use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
    let statement = owner_matches_task_id_labeled_statement(input.table_templates.tasks);
    let task = StatementArg::Int(input.task_id);
    let sql = render_source_text(&statement, &[task, StatementArg::Int(input.user_id)])?;
    let guard: Option<MysqlRow> = routed.fetch_optional(sql, ()).await?;
    if guard.is_some() {
        return Ok(true);
    }
    let statement = distinct_subtask_owners_statement(input.table_templates.subtasks);
    let sql = render_source_text(&statement, &[StatementArg::Int(input.task_id)])?;
    let owners: Vec<MysqlRow> = routed.fetch_all(sql, ()).await?;
    Ok(owners.len() == 1 && owners[0].get::<i64>("user_id")? == Some(input.user_id))
}

/// One projected `subtasks` column decoded as JSON.
fn row_json(row: &MysqlRow, column: &str) -> Option<Value> {
    let index = subtask_column_index(column)?;
    let value: Option<Json<Value>> = row.get_at(index).ok().flatten();
    value.map(|json| json.0)
}

/// `_normalize_executor_session`: keep the agent, the session/thread id and
/// the bot id; drop anything else.
pub fn normalize_executor_session(session: Option<&Value>) -> Option<Value> {
    let session = session?.as_object()?;
    let agent = session.get("agent").filter(|value| is_truthy(value))?;
    let session_id =
        truthy_value(session.get("sessionId")).or_else(|| truthy_value(session.get("session_id")));
    let thread_id =
        truthy_value(session.get("threadId")).or_else(|| truthy_value(session.get("thread_id")));
    if session_id.is_none() && thread_id.is_none() {
        return None;
    }
    let mut normalized = Map::new();
    normalized.insert(
        "agent".to_string(),
        Value::String(wegent_python_compat::json_compat::python_str(agent)),
    );
    if let Some(session_id) = session_id {
        normalized.insert(
            "sessionId".to_string(),
            Value::String(wegent_python_compat::json_compat::python_str(session_id)),
        );
    }
    if let Some(thread_id) = thread_id {
        normalized.insert(
            "threadId".to_string(),
            Value::String(wegent_python_compat::json_compat::python_str(thread_id)),
        );
    }
    if let Some(bot_id) = session.get("botId").or_else(|| session.get("bot_id"))
        && !bot_id.is_null()
    {
        normalized.insert("botId".to_string(), bot_id.clone());
    }
    Some(Value::Object(normalized))
}

/// `_merge_inherited_sessions`: normalize every group and keep the first
/// occurrence of each `(agent, botId, sessionId, threadId)` identity.
fn merge_inherited_sessions(groups: &[&[Value]]) -> Vec<Value> {
    let mut merged: Vec<Value> = Vec::new();
    let mut seen: Vec<(String, String, String, String)> = Vec::new();
    for sessions in groups {
        for session in sessions.iter() {
            let Some(normalized) = normalize_executor_session(Some(session)) else {
                continue;
            };
            let identity = session_identity(&normalized);
            if seen.contains(&identity) {
                continue;
            }
            seen.push(identity);
            merged.push(normalized);
        }
    }
    merged
}

/// The `(agent, botId, sessionId, threadId)` identity with Python's `or ""`.
fn session_identity(session: &Value) -> (String, String, String, String) {
    let field = |name: &str| {
        session
            .get(name)
            .filter(|value| is_truthy(value))
            .map(wegent_python_compat::json_compat::python_str)
            .unwrap_or_default()
    };
    (
        field("agent"),
        field("botId"),
        field("sessionId"),
        field("threadId"),
    )
}

/// `_build_legacy_session_bindings`: the persisted sessions addressed to a
/// coding Bot of this request, tagged with the task and the request user.
fn legacy_session_bindings(
    task_id: i64,
    user_id: i64,
    bot_configs: &[Value],
    persisted_sessions: &[Value],
) -> Vec<Value> {
    let mut bindings = Vec::new();
    for session in persisted_sessions {
        if !bot_configs
            .iter()
            .any(|bot| session_matches_coding_bot(session, bot, false))
        {
            continue;
        }
        let mut binding = session.as_object().cloned().unwrap_or_default();
        binding.insert("task_id".to_string(), Value::from(task_id));
        binding.insert("user_id".to_string(), Value::from(user_id));
        bindings.push(Value::Object(binding));
    }
    bindings
}

fn session_matches_coding_bot(session: &Value, bot: &Value, allow_unscoped: bool) -> bool {
    let (engine, id_key) = match bot["shell_type"].as_str() {
        Some("Codex") => ("codex", "threadId"),
        Some("ClaudeCode") => ("claudecode", "sessionId"),
        _ => return false,
    };
    let session_agent = session["agent"].as_str().unwrap_or_default();
    if !session_agent.replace(' ', "").eq_ignore_ascii_case(engine) {
        return false;
    }
    let Some(session_id) = session[id_key].as_str() else {
        return false;
    };
    if session_id.is_empty()
        || !session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return false;
    }
    let Some(session_bot) = session.get("botId") else {
        // Older fork snapshots can omit the Bot id.
        return allow_unscoped;
    };
    let bot_id = wegent_python_compat::json_compat::python_str(&bot["id"]);
    bot_id.bytes().all(|byte| byte.is_ascii_digit())
        && bot_id.parse::<i64>().is_ok_and(|id| id > 0)
        && bot_id == wegent_python_compat::json_compat::python_str(session_bot)
}

/// Python truthiness for a decoded JSON value.
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// The value when Python's `or` would keep it.
fn truthy_value(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| is_truthy(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn input<'a>(
        bots: &'a [Value],
        task_json: &'a Value,
        task_user_id: i64,
        user_id: i64,
        executor_deleted: bool,
        new_session: bool,
        allow_new_session_fallback: bool,
    ) -> SessionContextInput<'a> {
        SessionContextInput {
            task_id: 801406538674539,
            task_user_id,
            user_id,
            bot_configs: bots,
            task_json,
            executor_deleted,
            new_session,
            allow_new_session_fallback,
            is_subscription: false,
            subscription_owner_probe: true,
            table_templates: TableTemplates {
                tasks: "tasks_0711",
                subtasks: "subtasks_0711",
            },
        }
    }

    fn coding_bot(id: i64) -> Value {
        json!({"id": id, "shell_type": "ClaudeCode"})
    }

    #[tokio::test]
    async fn subscription_recovery_projects_bounded_sessions_on_the_production_path() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};

        let session = json!({
            "agent": "ClaudeCode", "bot_id": 23, "session_id": "old-session"
        });
        let fixture = MysqlRows::start_results(move |sql| {
            if sql.contains("AS anon_1_session") {
                assert!(sql.ends_with("LIMIT 50"), "{sql}");
                let row = vec![("anon_1_session", Cell::Text(session.to_string()))];
                return (row.clone(), vec![row.clone(), row]);
            }
            assert!(sql.contains("tasks_0711.user_id = 7"), "{sql}");
            let guard = vec![("id", Cell::I64(801406538674539))];
            (guard.clone(), vec![guard])
        })
        .await;
        let bots = [coding_bot(23)];
        for explicit in [false, true] {
            let task_json = if explicit {
                json!({})
            } else {
                json!({"metadata":{"labels":{"type":"subscription"}}})
            };
            for deleted in [false, true] {
                let mut input = input(&bots, &task_json, 7, 7, deleted, false, false);
                input.is_subscription = explicit;
                // No history setting is required for executor recovery.
                let (inherited, bindings) = build(&fixture.mysql, &input).await.unwrap();
                assert_eq!(inherited.len(), usize::from(deleted));
                assert_eq!(bindings.len(), 1);
                assert_eq!(bindings[0]["sessionId"], "old-session");
                assert_eq!(bindings[0]["botId"], 23);
                assert_eq!(bindings[0]["user_id"], 7);
            }
        }
        let queries = fixture.queries();
        assert_eq!(queries.len(), 8);
        for sql in queries
            .iter()
            .filter(|sql| sql.contains("AS anon_1_session"))
        {
            assert!(sql.contains("FROM subtasks_0711"));
            assert!(!sql.contains("subtasks_0711.result AS"));
        }
    }

    #[tokio::test]
    async fn legacy_subscription_checks_the_caller_in_one_base_query() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let fixture = MysqlRows::start_results(|sql| {
            assert!(sql.contains("FROM subtasks "));
            assert!(sql.contains("WHERE tasks.user_id = 8)"));
            assert!(sql.contains("IN ('23'))"));
            (vec![("anon_1_session", Cell::Text(String::new()))], vec![])
        })
        .await;
        let bots = [coding_bot(0), coding_bot(23)];
        let task_json = Value::Null;
        let mut query = input(&bots, &task_json, 7, 8, true, false, false);
        query.is_subscription = true;
        query.subscription_owner_probe = false;
        query.task_id = 51;
        assert_eq!(
            build(&fixture.mysql, &query).await.unwrap(),
            (vec![], vec![])
        );
        assert_eq!(fixture.queries().len(), 1);
    }

    #[tokio::test]
    async fn sharded_subscription_rejects_ambiguous_subtask_owners_before_reading_sessions() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let fixture = MysqlRows::start_results(|sql| {
            if sql.contains("FROM tasks_0711") {
                return (vec![("id", Cell::I64(0))], vec![]);
            }
            assert!(sql.contains("SELECT DISTINCT user_id"));
            let row = |id| vec![("user_id", Cell::I64(id))];
            (row(0), vec![row(7), row(8)])
        })
        .await;
        let bots = [coding_bot(23)];
        let task_json = Value::Null;
        let mut query = input(&bots, &task_json, 7, 7, false, false, false);
        query.is_subscription = true;
        assert_eq!(
            build(&fixture.mysql, &query).await.unwrap(),
            (vec![], vec![])
        );
        assert_eq!(fixture.queries().len(), 2);
    }

    fn persisted(agent: &str, bot_id: i64, field: &str, session_id: &str) -> Value {
        json!({"agent": agent, "botId": bot_id, field: session_id})
    }

    /// The predicate's false branches: a different owner, a new session, and a
    /// non-coding shell all leave the context empty and issue no listing.
    #[test]
    fn the_needs_bindings_predicate_matches_the_source() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        assert!(needs_bindings(&input(
            &bots, &task_json, 5831, 5831, false, false, false
        )));
        assert!(!needs_bindings(&input(
            &bots, &task_json, 1809, 5831, false, false, false
        )));
        assert!(!needs_bindings(&input(
            &bots, &task_json, 5831, 5831, false, true, false
        )));
        let chat = [json!({"id": 637588, "shell_type": "Chat"})];
        assert!(!needs_bindings(&input(
            &chat, &task_json, 5831, 5831, false, false, false
        )));
        let codex = [json!({"id": 637588, "shell_type": "Codex"})];
        assert!(needs_bindings(&input(
            &codex, &task_json, 5831, 5831, false, false, false
        )));
    }

    /// A request that needs no bindings and has no deleted executor issues no
    /// SQL at all.
    #[tokio::test]
    async fn a_context_free_request_reads_nothing() {
        let mysql = wegent_backend_test_support::KindQueryCapture::default();
        let task_json = json!({});
        let chat = [json!({"id": 637588, "shell_type": "Chat"})];
        let (inherited, bindings) = build(
            &mysql,
            &input(&chat, &task_json, 5831, 5831, false, false, false),
        )
        .await
        .expect("context");
        assert!(inherited.is_empty());
        assert!(bindings.is_empty());
        assert!(mysql.queries().is_empty(), "{:?}", mysql.queries());
    }

    /// A coding shell with an owned task issues the owner guard first; a
    /// failed guard short-circuits before the listing, exactly like the
    /// deployment store's `_owner_matches_task_id` check.
    #[tokio::test]
    async fn a_failed_owner_guard_stops_before_the_listing() {
        let mysql = wegent_backend_test_support::KindQueryCapture::default();
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let (inherited, bindings) = build(
            &mysql,
            &input(&bots, &task_json, 5831, 5831, false, false, false),
        )
        .await
        .expect("context");
        assert!(inherited.is_empty());
        assert!(bindings.is_empty());
        let calls = mysql.queries();
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert_eq!(calls[0].args, 2, "the owner guard binds task and user");
        assert_eq!(
            calls[0].sql,
            "SELECT id FROM tasks_0711 WHERE id = ? AND user_id = ? LIMIT 1"
        );
    }

    /// The deployment's table templates reach the statements unchanged; the
    /// routing layer renders `{{tasks}}` / `{{subtasks}}` to the task's shard
    /// when the statement executes, so no base table name is hardcoded here.
    #[tokio::test]
    async fn the_deployment_templates_reach_the_statements() {
        let mysql = wegent_backend_test_support::KindQueryCapture::default();
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let mut context = input(&bots, &task_json, 5831, 5831, false, false, false);
        context.table_templates = TableTemplates {
            tasks: "{{tasks}}",
            subtasks: "{{subtasks}}",
        };
        let _ = build(&mysql, &context).await.expect("context");
        let calls = mysql.queries();
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert!(
            calls[0].sql.contains("FROM {{tasks}}"),
            "the guard keeps the deployment template: {calls:?}"
        );
    }

    /// Keep the recorded filters while restoring message order outside MySQL.
    #[test]
    fn the_listing_statement_matches_the_recording() {
        let statement = assistant_subtasks_by_task_statement("subtasks_0711");
        assert!(
            statement.contains("FROM subtasks_0711"),
            "the resolved deployment table is used: {statement}"
        );
        assert!(
            statement
                .contains("WHERE subtasks_0711.task_id = ? AND subtasks_0711.`role` = 'ASSISTANT'"),
            "{statement}"
        );
        assert!(!statement.contains("ORDER BY"), "{statement}");
        assert_eq!(statement.matches('?').count(), 1);
    }

    /// An empty listing leaves the context empty.
    #[test]
    fn an_empty_listing_produces_no_context() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let (inherited, bindings) = context_from(
            &input(&bots, &task_json, 5831, 5831, false, false, false),
            Vec::new(),
        );
        assert!(inherited.is_empty());
        assert!(bindings.is_empty());
    }

    /// A continuation with no authenticated session evidence must be rebuilt
    /// as a new native session instead of resuming an unproven marker.
    #[test]
    fn an_empty_listing_selects_a_new_session_when_fallback_is_allowed() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let continuation = input(&bots, &task_json, 5831, 5831, false, false, true);
        let (inherited, bindings) = context_from(&continuation, Vec::new());
        assert!(should_start_new_session(
            &continuation,
            &inherited,
            &bindings
        ));
        assert!(inherited.is_empty());
        assert!(bindings.is_empty());
    }

    /// Existing sessions and explicit new sessions are already unambiguous;
    /// they do not need this fallback decision.
    #[test]
    fn new_session_fallback_only_applies_to_unproven_continuations() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let unproven = input(&bots, &task_json, 5831, 5831, false, false, true);
        let (inherited, bindings) = context_from(&unproven, Vec::new());
        assert!(should_start_new_session(&unproven, &inherited, &bindings));

        let explicit_new = input(&bots, &task_json, 5831, 5831, false, true, true);
        let (inherited, bindings) = context_from(&explicit_new, Vec::new());
        assert!(!should_start_new_session(
            &explicit_new,
            &inherited,
            &bindings
        ));

        let other_user = input(&bots, &task_json, 1809, 5831, false, false, true);
        let (inherited, bindings) = context_from(&other_user, Vec::new());
        assert!(!should_start_new_session(
            &other_user,
            &inherited,
            &bindings
        ));

        let fallback_disabled = input(&bots, &task_json, 5831, 5831, false, false, false);
        let (inherited, bindings) = context_from(&fallback_disabled, Vec::new());
        assert!(!should_start_new_session(
            &fallback_disabled,
            &inherited,
            &bindings
        ));
    }

    /// Persisted proof and explicitly inherited sessions represent an
    /// authenticated continuation and must keep the existing session.
    #[test]
    fn new_session_fallback_keeps_authenticated_sessions() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let continuation = input(&bots, &task_json, 5831, 5831, false, false, true);

        let persisted = vec![persisted("claudeCode", 637588, "sessionId", "session-1")];
        let (inherited, bindings) = context_from(&continuation, persisted);
        assert!(!should_start_new_session(
            &continuation,
            &inherited,
            &bindings
        ));

        let fork_json = json!({"spec": {"fork": {"runtime": {"sessions": [
            {"agent": "claudeCode", "sessionId": "fork-session"}
        ]}}}});
        let fork_input = input(&bots, &fork_json, 5831, 5831, false, false, true);
        let (inherited, bindings) = context_from(&fork_input, Vec::new());
        assert!(!should_start_new_session(
            &fork_input,
            &inherited,
            &bindings
        ));

        let unrelated_fork = json!({"spec": {"fork": {"runtime": {"sessions": [
            {"agent": "Codex", "threadId": "codex-thread"},
            {"agent": "ClaudeCode", "botId": 637589, "sessionId": "other-bot"},
            {"agent": "ClaudeCode", "botId": 637588, "threadId": "wrong-id"},
            {"agent": "ClaudeCode", "botId": 637588, "sessionId": "invalid id"}
        ]}}}});
        let fork_input = input(&bots, &unrelated_fork, 5831, 5831, false, false, true);
        let (inherited, bindings) = context_from(&fork_input, Vec::new());
        assert!(should_start_new_session(&fork_input, &inherited, &bindings));
    }

    /// A persisted ClaudeCode session addressed to the request's Bot becomes a
    /// legacy binding tagged with the task and the user.
    #[test]
    fn a_persisted_session_becomes_a_legacy_binding() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let sessions = vec![persisted("claudeCode", 637588, "sessionId", "session-1")];
        let (inherited, bindings) = context_from(
            &input(&bots, &task_json, 5831, 5831, false, false, false),
            sessions,
        );
        assert!(inherited.is_empty(), "no deleted executor");
        assert_eq!(
            bindings,
            vec![json!({
                "agent": "claudeCode",
                "botId": 637588,
                "sessionId": "session-1",
                "task_id": 801406538674539i64,
                "user_id": 5831,
            })]
        );
    }

    /// `_build_legacy_session_bindings` drops a session whose engine, bot id
    /// or session id does not match an allowed coding Bot.
    #[test]
    fn a_session_for_another_bot_or_engine_is_not_bound() {
        let task_json = json!({});
        let bots = [coding_bot(637588)];
        let sessions = vec![
            persisted("claudeCode", 111111, "sessionId", "session-1"),
            persisted("codex", 637588, "threadId", "thread-1"),
            persisted("claudeCode", 637588, "sessionId", "bad session id"),
        ];
        let (_, bindings) = context_from(
            &input(&bots, &task_json, 5831, 5831, false, false, false),
            sessions,
        );
        assert!(bindings.is_empty(), "{bindings:?}");
    }

    /// `executor_deleted` merges the persisted sessions into the inherited
    /// list even when the request has no coding shell to bind them to.
    #[test]
    fn a_deleted_executor_inherits_the_persisted_sessions() {
        let task_json = json!({});
        let chat = [json!({"id": 637588, "shell_type": "Chat"})];
        let sessions = vec![persisted("claudeCode", 637588, "sessionId", "session-1")];
        let (inherited, bindings) = context_from(
            &input(&chat, &task_json, 5831, 5831, true, false, false),
            sessions,
        );
        assert_eq!(
            inherited,
            vec![json!({"agent": "claudeCode", "botId": 637588, "sessionId": "session-1"})]
        );
        assert!(bindings.is_empty());
    }

    /// The task CRD's fork sessions lead the inherited list, and a duplicate
    /// identity is kept once.
    #[test]
    fn fork_sessions_lead_and_deduplicate() {
        let task_json = json!({"spec": {"fork": {"runtime": {"sessions": [
            {"agent": "codex", "threadId": "thread-1"},
            {"agent": "codex", "threadId": "thread-1"},
        ]}}}});
        let chat = [json!({"id": 637588, "shell_type": "Chat"})];
        // The persisted row repeats the fork session's identity
        // (`(agent, botId, sessionId, threadId)`, no bot id here).
        let sessions = vec![json!({"agent": "codex", "threadId": "thread-1"})];
        let (inherited, _) = context_from(
            &input(&chat, &task_json, 5831, 5831, true, false, false),
            sessions,
        );
        assert_eq!(
            inherited,
            vec![json!({"agent": "codex", "threadId": "thread-1"})]
        );
    }
}
