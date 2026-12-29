// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn payload_defaults_match_the_source_model() {
    let payload =
        ChatSendPayload::parse(&json!({"team_id": 110467, "message": "hi"})).expect("valid");
    assert_eq!(payload.team_id, 110_467);
    assert!(payload.enable_deep_thinking);
    assert!(!payload.enable_web_search);
    assert!(!payload.enable_clarification);
    assert!(!payload.is_group_chat);
    assert_eq!(payload.client_origin, CLIENT_ORIGIN_FRONTEND);
    assert_eq!(payload.effective_task_type(), TASK_TYPE_CHAT);
}

#[test]
fn image_turn_stores_the_selected_generation_size() {
    let payload = ChatSendPayload::parse(&json!({
        "team_id": 1,
        "message": "Draw a circle",
        "task_type": "image",
        "force_override_bot_model": "gpt-image-e2e",
        "generate_params": {"size": "1536x1024"}
    }))
    .unwrap();
    assert_eq!(
        payload.image_result(payload.generation_options().as_ref()),
        Some(json!({
            "image_config": {"model": "gpt-image-e2e", "size": "1536x1024"}
        }))
    );
}

#[test]
fn video_turn_stores_the_selected_video_model_and_settings() {
    let payload = ChatSendPayload::parse(&json!({
        "team_id": 1,
        "message": "Make a video",
        "task_type": "video",
        "force_override_bot_model": "Seedance-2.6",
        "generate_params": {
            "model": "Seedance-2.6",
            "model_display_name": "Seedance 2.6",
            "resolution": "720p",
            "ratio": "adaptive",
            "duration": 10,
            "generation_mode_id": "omni_reference"
        }
    }))
    .unwrap();
    assert_eq!(
        payload.user_result(payload.generation_options().as_ref(), None),
        Some(json!({
            "video_config": {
                "model": "Seedance-2.6",
                "model_display_name": "Seedance 2.6",
                "resolution": "720p",
                "ratio": "adaptive",
                "duration": 10,
                "generation_mode_id": "omni_reference"
            }
        }))
    );
}

#[test]
fn payload_requires_the_source_required_fields() {
    let missing_team = ChatSendPayload::parse(&json!({"message": "x"})).unwrap_err();
    assert!(missing_team.contains("team_id"), "{missing_team}");
    let missing_message = ChatSendPayload::parse(&json!({"team_id": 1})).unwrap_err();
    assert!(missing_message.contains("message"), "{missing_message}");
    let unsupported_origin =
        ChatSendPayload::parse(&json!({"team_id": 1, "message": "x", "client_origin": "bogus"}))
            .unwrap_err();
    assert!(
        unsupported_origin.contains("client_origin"),
        "{unsupported_origin}"
    );
}

#[test]
fn a_direct_chat_always_triggers_the_ai() {
    assert!(should_trigger_ai_response(
        &json!({"spec": {"is_group_chat": false}}),
        "hello",
        "wegent-chat",
        false,
    ));
    assert!(should_trigger_ai_response(
        &json!({}),
        "hello",
        "wegent-chat",
        false,
    ));
}

#[test]
fn a_group_chat_requires_the_team_mention() {
    let group = json!({"spec": {"is_group_chat": true}});
    assert!(!should_trigger_ai_response(
        &group,
        "hello everyone",
        "wegent-chat",
        false,
    ));
    assert!(should_trigger_ai_response(
        &group,
        "hello @wegent-chat",
        "wegent-chat",
        false,
    ));
    // A new task's request flag marks the group mode when the CRD is empty.
    assert!(!should_trigger_ai_response(
        &json!({}),
        "hello everyone",
        "wegent-chat",
        true,
    ));
}

#[test]
fn the_ack_matches_the_recorded_shape() {
    assert_eq!(
        success_ack(893_490_636_671_579, 893_490_636_671_583, 3, false),
        json!({
            "task_id": 893_490_636_671_579_i64,
            "subtask_id": 893_490_636_671_583_i64,
            "message_id": 3,
            "assistant_scheduled": false,
        })
    );
}

#[test]
fn the_room_follows_the_client_origin() {
    assert_eq!(
        task_room(893_490_636_671_579, false),
        "task:893490636671579"
    );
    assert_eq!(
        task_room(893_490_636_671_579, true),
        "wework:task:893490636671579"
    );
}

#[test]
fn the_task_rewrite_carries_the_recorded_labels_and_pending_status() {
    // The recorded chat:send Task rewrite (qs161) keeps the existing
    // labels, stamps the request's model override and flips the status to
    // PENDING while preserving the previous result.
    let mut task = json!({
        "metadata": {
            "labels": {
                "type": "online",
                "source": "chat_shell",
                "modelId": "old-model",
                "taskType": "chat",
                "autoDeleteExecutor": "false",
            }
        },
        "status": {
            "state": "Available",
            "status": "COMPLETED",
            "progress": 100,
            "result": {"value": "previous answer"},
        }
    });
    crate::responses::create::continuation::apply_request_labels(
        &mut task,
        Some("huoshan-deepseek-flash(公网)"),
        true,
        None,
    );
    crate::responses::create::continuation::mark_pending(&mut task, "2026-11-05T17:03:32.858709");
    assert_eq!(
        task["metadata"]["labels"]["modelId"],
        "huoshan-deepseek-flash(公网)"
    );
    assert_eq!(task["metadata"]["labels"]["forceOverrideBotModel"], "true");
    assert_eq!(task["metadata"]["labels"]["source"], "chat_shell");
    assert_eq!(task["metadata"]["labels"]["autoDeleteExecutor"], "false");
    assert_eq!(task["status"]["status"], "PENDING");
    assert_eq!(task["status"]["progress"], 0);
    assert_eq!(task["status"]["result"]["value"], "previous answer");
}

/// The recorded pair: user `message_id` 3 / assistant 4, both numbered by
/// `next_message_ids` from the task's previous max (2). The ACK uses the
/// user subtask's own number (`ChatSessionSetup::user_message_id`).
#[test]
fn the_ack_message_id_is_the_user_subtask_number() {
    let ids = wegent_task_store::message_pair::next_message_ids(Some(2));
    assert_eq!(ids.next_message_id, 3);
    assert_eq!(ids.parent_id, 2);
    let ack = success_ack(1, 2, ids.next_message_id, true);
    assert_eq!(ack["message_id"], 3);
    assert_eq!(ack["assistant_scheduled"], true);
}

#[test]
fn error_acks_are_source_dicts_without_the_reply_envelope() {
    let ack = error_ack("Task not found");
    assert_eq!(ack, json!({"error": "Task not found"}));
    assert!(ack.get("ok").is_none());
}

/// Source binds two timestamp shapes from the same `datetime.now()`: the
/// `tasks.updated_at` column is SQLAlchemy's `datetime` (space-separated),
/// while the flushed CRD's `status.updatedAt` keeps `isoformat()`'s "T".
/// The session input therefore takes the row shape for the column and the
/// CRD shape for `mark_pending`; recorded qs161 binds
/// `updated_at='2026-11-05 17:03:32.804418'`.
#[test]
fn the_task_update_binds_the_row_timestamp_shape() {
    let now = chrono::NaiveDateTime::parse_from_str(
        "2026-11-05 17:03:32.804418",
        "%Y-%m-%d %H:%M:%S%.6f",
    )
    .expect("parse");
    let row = row_timestamp(now);
    let crd = crd_timestamp(now);
    assert_eq!(row, "2026-11-05 17:03:32.804418");
    assert!(!row.contains('T'), "{row}");
    assert_eq!(crd, "2026-11-05T17:03:32.804418");
    let mut task = json!({"status": {"status": "COMPLETED"}});
    crate::responses::create::continuation::mark_pending(&mut task, &crd);
    assert_eq!(task["status"]["updatedAt"], json!(crd));
}

/// The handler renders qs150 through the deployment's `tasks` table
/// template, so a sharded store's routing expands every alias to the
/// task id's physical shard (`tasks_0357`) instead of the base `tasks`.
#[test]
fn the_task_read_renders_the_deployment_shard_template() {
    let sql = active_task_projection_statement("{{tasks}}");
    assert!(
        sql.starts_with("SELECT {{tasks}}.id AS {{tasks}}_id, "),
        "{sql}"
    );
    assert!(sql.contains("\nFROM {{tasks}} \n"), "{sql}");
    assert!(
        sql.contains(
            "WHERE {{tasks}}.id = ? AND {{tasks}}.kind = 'Task' AND {{tasks}}.is_active IN (1, 2)"
        ),
        "{sql}"
    );
    assert!(
        !sql.contains("tasks_0357") && !sql.contains("FROM tasks "),
        "{sql}"
    );
}

#[test]
fn the_task_read_uses_the_recorded_active_shape() {
    let sql = active_task_projection_statement("tasks_0357");
    // The recorded qs150 keeps SQLAlchemy's labeled projection.
    assert!(
        sql.starts_with("SELECT tasks_0357.id AS tasks_0357_id, "),
        "{sql}"
    );
    assert!(sql.contains("is_active IN (1, 2)"), "{sql}");
    assert!(!sql.contains("JSON_EXTRACT"), "{sql}");
    // The plain sharded-store projection must not be used here: it is what
    // the engine rejected as an unmatched prepared statement.
    assert!(!sql.contains("SELECT id, user_id, kind"), "{sql}");
}

/// The recorded qs152: the interactive-form pending scan keeps the ORM's
/// labeled projection, the shard table as alias, and the descending order.
#[test]
fn the_form_scan_uses_the_recorded_desc_statement() {
    let sql = crate::task_store_statements::subtasks_by_task_desc_statement("subtasks_0357");
    assert!(
        sql.starts_with("SELECT subtasks_0357.id AS subtasks_0357_id, "),
        "{sql}"
    );
    assert!(sql.contains("\nFROM subtasks_0357 \n"), "{sql}");
    assert!(
        sql.contains(
            "WHERE subtasks_0357.task_id = ? ORDER BY subtasks_0357.message_id DESC, \
             subtasks_0357.id DESC"
        ),
        "{sql}"
    );
    // No flat column list and no unqualified predicate.
    assert!(!sql.contains("SELECT id, user_id"), "{sql}");
    assert!(!sql.contains("WHERE task_id = ?"), "{sql}");
}

#[tokio::test]
async fn the_form_candidate_query_uses_the_bounded_projection() {
    use crate::sql_test_support::mysql_rows::MysqlRows;

    for subscription in [false, true] {
        let fixture = MysqlRows::start_results(|_| {
            (
                vec![("id", crate::sql_test_support::mysql_rows::Value::I64(1))],
                Vec::new(),
            )
        })
        .await;
        assert!(
            validate_interactive_form_answer_on(
                &mut &fixture.mysql,
                "subtasks",
                RouteKey::Task(42),
                42,
                None,
                subscription,
            )
            .await
            .unwrap()
            .is_ok()
        );
        let queries = fixture.queries();
        assert_eq!(queries.len(), 1);
        if subscription {
            assert!(queries[0].contains("LIMIT 50)"));
            assert!(!queries[0].contains("subtasks.result AS"));
        } else {
            assert_eq!(
                queries[0],
                crate::task_store_statements::subtasks_by_task_desc_statement("subtasks")
            );
        }
    }
}

#[tokio::test]
async fn an_expired_native_form_allows_a_new_message_and_rejects_a_late_answer() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as SqlValue};

    let answer = json!({"type": INTERACTIVE_FORM_TOOL_MARKER, "tool_use_id": "latest"});
    for subscription in [false, true] {
        for (deadline, expired) in [(1, true), (9_007_199_254_740_991_i64, false)] {
            let fixture = MysqlRows::start(move |_| {
                let output = json!({
                    "__deferred_user_input__": true,
                    "expires_at_unix_ms": deadline
                });
                let blocks = json!([
                    {
                        "tool_name": INTERACTIVE_FORM_TOOL_MARKER,
                        "tool_use_id": "older",
                        "render_payload": {"type": INTERACTIVE_FORM_TOOL_MARKER, "questions": [{}]}
                    },
                    {
                        "tool_name": INTERACTIVE_FORM_TOOL_MARKER,
                        "tool_use_id": "latest",
                        "render_payload": {"type": INTERACTIVE_FORM_TOOL_MARKER, "questions": [{}]},
                        "tool_output": if subscription { json!(output.to_string()) } else { output },
                    }
                ]);
                if subscription {
                    return vec![
                        ("id", SqlValue::I64(2)),
                        ("message_id", SqlValue::I64(1)),
                        ("blocks", SqlValue::Text(blocks.to_string())),
                    ];
                }
                let column = |name| crate::task_store_statements::subtask_column_index(name).unwrap();
                let mut row = vec![("unused", SqlValue::Null); column("result") + 1];
                row[column("role")] = ("subtasks_role", SqlValue::Text("ASSISTANT".to_owned()));
                row[column("result")] = (
                    "subtasks_result",
                    SqlValue::Text(json!({"blocks": blocks}).to_string()),
                );
                row
            })
            .await;
            let send = validate_interactive_form_answer_on(
                &mut &fixture.mysql,
                "subtasks",
                RouteKey::Task(42),
                42,
                None,
                subscription,
            )
            .await
            .unwrap();
            let submit = validate_interactive_form_answer_on(
                &mut &fixture.mysql,
                "subtasks",
                RouteKey::Task(42),
                42,
                answer.as_object(),
                subscription,
            )
            .await
            .unwrap();
            if expired {
                assert!(!send.unwrap());
                assert_eq!(submit.unwrap_err()["error"], "interactive_form_not_pending");
            } else {
                assert_eq!(send.unwrap_err()["error"], "pending_interactive_form");
                assert!(submit.unwrap());
            }
        }
    }
}

/// The recorded qs155: the session's existing-subtask read keeps the ORM
/// labels plus the `message_id, created_at` ordering in SQL.
#[test]
fn the_session_subtask_read_keeps_the_recorded_ordering_offsets() {
    let sql = crate::task_store_statements::subtasks_by_task_message_ordered_labeled_statement(
        "subtasks_0357",
    );
    assert!(
        sql.starts_with("SELECT subtasks_0357.id AS subtasks_0357_id, "),
        "{sql}"
    );
    assert!(
        sql.contains(
            "WHERE subtasks_0357.task_id = ? ORDER BY subtasks_0357.message_id ASC, \
             subtasks_0357.created_at ASC"
        ),
        "{sql}"
    );
    assert!(!sql.contains("SELECT id, user_id"), "{sql}");
}

/// The recorded qs153/qz154/qs157 task reads carry the shard table as the
/// alias prefix and a table-qualified predicate.
#[test]
fn the_owned_task_reads_use_the_recorded_labeled_shape() {
    let owned = crate::task_store_statements::active_task_owned_labeled_statement("tasks_0357");
    assert!(
        owned.starts_with("SELECT tasks_0357.id AS tasks_0357_id, "),
        "{owned}"
    );
    assert!(
        owned.contains(
            "WHERE tasks_0357.id = ? AND tasks_0357.kind = 'Task' AND \
             tasks_0357.is_active IN (1) AND tasks_0357.user_id = ? \n LIMIT 1"
        ),
        "{owned}"
    );
    let guard = crate::task_store_statements::owner_matches_task_id_labeled_statement("tasks_0357");
    assert_eq!(
        guard,
        "SELECT tasks_0357.id AS tasks_0357_id \nFROM tasks_0357 \n\
         WHERE tasks_0357.id = ? AND tasks_0357.user_id = ? \n LIMIT 1"
    );
}

/// `get_pending_interactive_form`'s block scan: the last answered-form
/// tool block is the pending form; a result without one is not.
#[test]
fn the_pending_form_scan_reads_the_rendered_question_block() {
    let result = json!({
        "blocks": [
            {"tool_name": "bash", "tool_use_id": "call_1"},
            {
                "tool_name": "interactive_form_question",
                "tool_use_id": "call_form",
                "render_payload": {
                    "type": "interactive_form_question",
                    "questions": [{"id": "q1", "label": "name"}]
                }
            }
        ]
    });
    let form = pending_form_in_result(&result).expect("pending form");
    assert_eq!(form.tool_use_id, "call_form");
    assert!(pending_form_in_result(&json!({"blocks": []})).is_none());
    assert!(
        pending_form_in_result(&json!({
            "blocks": [{
                "tool_name": "interactive_form_question",
                "tool_use_id": "call_form",
                "render_payload": {"type": "interactive_form_question", "questions": []}
            }]
        }))
        .is_none(),
        "an empty question list is not a pending form"
    );
}

/// The recorded qs148/qs149 read order.
struct RecordingSql {
    calls: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl Default for RecordingSql {
    fn default() -> Self {
        Self {
            calls: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
        }
    }
}

#[async_trait::async_trait]
impl crate::request_sql::RequestSql for RecordingSql {
    async fn execute_statement(
        &mut self,
        _route: crate::request_sql::RouteKey,
        _sql: &str,
        _arguments: crate::request_sql::StatementArgs,
    ) -> brz_mysql::MysqlResult<brz_mysql::MysqlExecution> {
        panic!("the resolution reads at most")
    }

    async fn fetch_optional_row(
        &mut self,
        _route: crate::request_sql::RouteKey,
        sql: &str,
        _arguments: crate::request_sql::StatementArgs,
    ) -> brz_mysql::MysqlResult<Option<brz_mysql::MysqlRow>> {
        self.calls.lock().unwrap().push(sql.to_string());
        Ok(None)
    }

    async fn fetch_all_rows(
        &mut self,
        _route: crate::request_sql::RouteKey,
        _sql: &str,
        _arguments: crate::request_sql::StatementArgs,
    ) -> brz_mysql::MysqlResult<Vec<brz_mysql::MysqlRow>> {
        panic!("the resolution reads at most one row")
    }
}

/// `qs148` opens the transaction: the users-by-id read precedes the
/// client-team read, both on the caller's handle. The read is the Source's
/// direct `db.query(User)` statement, not the deployment `userReader`, so
/// no `user:v2:data:{id}` cache GET is issued here.
#[tokio::test]
async fn the_transaction_reads_users_before_the_team() {
    let mut sql = RecordingSql::default();
    let mysql = crate::sql_test_support::mysql_rows::MysqlRows::start(|_| Vec::new()).await;
    let store = crate::task_store::DefaultTaskStore::new(mysql.mysql.clone());
    let outcome = resolve_scope_on(&mut sql, 6501, 110_467, None, &store)
        .await
        .expect("no database failure");
    assert!(outcome.is_err(), "the recording has no user");
    let calls = sql.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("FROM users"), "{}", calls[0]);
    assert!(calls[0].contains("WHERE users.id = ?"), "{}", calls[0]);
    assert_eq!(calls[0], crate::user_reader::USER_BY_ID_QUERY);
}

/// `prepare_execution_session` walks `spec.members` in order and resolves
/// each member Bot through the cached reader, keeping the first that
/// resolves (`lifecycle.py:256-277`). The capture fake never resolves a
/// Bot, so every member is read once, in member order, and the result is
/// the Source's `No valid bots found in team` case.
#[tokio::test]
async fn the_first_available_bot_reads_members_in_order() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let cache: crate::task_skills::kinds::KindCacheStore<'_, _> =
        crate::task_skills::kinds::KindCacheStore::sql(&mysql);
    let team = json!({
        "spec": {"members": [
            {"botRef": {"name": "first", "namespace": "ns-b"}},
            {"botRef": {"name": "second", "namespace": "ns-b"}},
        ]}
    });
    let resolved = resolve_first_available_bot(&cache, 6501, &team, None)
        .await
        .expect("the capture fake fails no read");
    assert!(resolved.is_none());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 2, "one cached read per member");
    assert!(queries[0].sql.contains("kinds.name"));
    assert_eq!(queries[0].args, 3);
}

/// A team without members resolves no Bot and issues no read, which the
/// caller rejects with the Source's `No valid bots found in team`.
#[tokio::test]
async fn a_team_without_members_resolves_no_bot() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let cache: crate::task_skills::kinds::KindCacheStore<'_, _> =
        crate::task_skills::kinds::KindCacheStore::sql(&mysql);
    let resolved =
        resolve_first_available_bot(&cache, 6501, &json!({"spec": {"members": []}}), None)
            .await
            .expect("no member means no read");
    assert!(resolved.is_none());
    assert!(mysql.queries().is_empty());
}

/// `_trigger_ai`'s leading `db.refresh(task)` runs on the handler's
/// admitted path before the ACK; its statement is the Source's primary-key
/// task projection (`f084b6fc` qs170), not the active-task shape.
#[test]
fn the_post_commit_refresh_reads_the_task_by_primary_key() {
    let sql = crate::task_store_project::task_by_id_refresh_statement("tasks_0357");
    assert_eq!(
        sql,
        "SELECT tasks_0357.id, tasks_0357.user_id, tasks_0357.kind, \
         tasks_0357.name, tasks_0357.namespace, tasks_0357.json, \
         tasks_0357.is_active, tasks_0357.created_at, tasks_0357.updated_at, \
         tasks_0357.project_id, tasks_0357.client_origin, \
         tasks_0357.is_group_chat \nFROM tasks_0357 \nWHERE tasks_0357.id = ?"
    );
    assert!(!sql.contains("is_active IN"));
    assert!(!sql.to_uppercase().contains("LIMIT"));
}

/// `create_task_and_subtasks` refreshes the assistant subtask right after
/// the task (`task_manager.py:849-855`), by primary key (`f084b6fc` qs171).
#[test]
fn the_post_commit_refresh_reads_the_assistant_by_primary_key() {
    let sql = crate::task_store_statements::subtask_by_id_refresh_statement("subtasks_0357");
    assert!(sql.starts_with("SELECT id, user_id, task_id, team_id, title"));
    assert!(sql.contains("FROM `subtasks_0357`"), "{sql}");
    assert!(sql.ends_with("WHERE subtasks_0357.id = ?"), "{sql}");
    assert!(!sql.to_uppercase().contains("LIMIT"));
}

/// The spawned trigger must not repeat the handler's refreshes: its own
/// body performs no task/assistant read (comments naming the helper are
/// fine; only real calls count).
#[test]
fn the_spawned_trigger_does_not_refresh_the_task_again() {
    let source = include_str!("../chat_trigger.rs");
    let production = source.split("#[cfg(test)]").next().expect("production");
    assert!(!production.contains("refresh_task("));
    let trigger = production
        .split("async fn trigger_ai(")
        .nth(1)
        .expect("trigger_ai production body");
    assert!(!trigger.contains(".refresh_subtask("));
}

/// Source refreshes at two commit points, one occurrence per call: task,
/// user, assistant (`lifecycle.py:421-429`) and task, assistant
/// (`task_manager.py:849-855`). The handler must issue all five.
#[test]
fn the_post_commit_refresh_pairs_follow_the_source_commit_points() {
    let source = include_str!("handle.rs");
    let production = source.split("#[cfg(test)]").next().expect("production");
    let post_commit = production
        .split_once("match outcome {")
        .expect("post-commit branch")
        .1;
    assert_eq!(post_commit.matches("refresh_task_from_writer(").count(), 2);
    assert_eq!(
        post_commit.matches("refresh_subtask_from_writer(").count(),
        3
    );
    let first_task = post_commit
        .find("refresh_task_from_writer(")
        .expect("first task read");
    let user = post_commit
        .find("refresh_subtask_from_writer(")
        .expect("user read");
    let second_task = post_commit[first_task + 1..]
        .find("refresh_task_from_writer(")
        .map(|offset| first_task + 1 + offset)
        .expect("second task read");
    assert!(first_task < user && user < second_task);
}

/// The memory block reloads by primary key: the user subtask first, then
/// `build_context_messages`' candidate set — `COMPLETED` `USER`/`ASSISTANT`
/// rows only, the newest `context_limit - 1` of them, in message order
/// (`f084b6fc` qs173-175). Their `message_id` values must never be bound.
#[test]
fn the_memory_reload_binds_subtask_ids_not_message_ids() {
    // Recorded rows in message order: 580 (msg 0, not completed), 581
    // (msg 1, USER), 582 (msg 2, ASSISTANT). `MEMORY_CONTEXT_MESSAGES`
    // defaults to 3, so `history_count` is 2 and the newest two are
    // reloaded oldest-to-newest: 581 then 582.
    let rows = vec![
        (
            893_490_636_671_580,
            "RUNNING".to_string(),
            "USER".to_string(),
        ),
        (
            893_490_636_671_581,
            "COMPLETED".to_string(),
            "USER".to_string(),
        ),
        (
            893_490_636_671_582,
            "COMPLETED".to_string(),
            "ASSISTANT".to_string(),
        ),
    ];
    let history = memory_history_ids(&rows, 3);
    assert_eq!(history, vec![893_490_636_671_581, 893_490_636_671_582]);
    let ids = memory_reload_ids(893_490_636_671_583, &history);
    assert_eq!(
        ids,
        vec![
            893_490_636_671_583,
            893_490_636_671_581,
            893_490_636_671_582
        ]
    );
    assert!(!ids.contains(&3));
    assert!(!ids.contains(&2));
    // `context_limit` caps the history at its first `limit - 1` slots; a
    // completed row outside that window is not reloaded.
    assert_eq!(memory_history_ids(&rows, 2), vec![893_490_636_671_582]);
    // An empty history (new task) reloads only the user subtask.
    assert_eq!(memory_reload_ids(42, &[]), vec![42]);
}

/// `is_memory_enabled_for_user`'s preference half
/// (`app/services/memory/__init__.py:41-108`): an absent preference keeps
/// the service default, an explicit value overrides it with the source's
/// normalization, and malformed preferences default to enabled.
#[test]
fn the_memory_decision_reads_the_fresh_preferences() {
    assert!(memory_preference_enabled(""));
    assert!(memory_preference_enabled("{}"));
    assert!(!memory_preference_enabled(r#"{"memory_enabled": false}"#));
    assert!(memory_preference_enabled(r#"{"memory_enabled": true}"#));
    assert!(!memory_preference_enabled(r#"{"memory_enabled": "false"}"#));
    assert!(memory_preference_enabled(r#"{"memory_enabled": "on"}"#));
    assert!(!memory_preference_enabled(r#"{"memory_enabled": 0}"#));
    assert!(memory_preference_enabled(r#"{"memory_enabled": 1}"#));
    // An unrelated preference does not disable memory.
    assert!(memory_preference_enabled(r#"{"theme": "dark"}"#));
    // Malformed JSON and non-object roots fall back to the default.
    assert!(memory_preference_enabled("not-json"));
    assert!(memory_preference_enabled("[1, 2]"));
    // The deployment flag gates the decision before any preference value.
    if !crate::users_features::memory_enabled() {
        assert!(!is_memory_enabled_for_user(r#"{"memory_enabled": true}"#));
    }
}

/// The two user refreshes the chat turn issues after the setup commit keep
/// their recorded projections: the memory-preference step uses the labeled
/// `Session.get` projection (`f084b6fc` qs172) while `_trigger_ai`'s
/// `db.refresh(user)` uses the bare entity projection (`e06fe28f` qs118).
/// Both carry no `LIMIT`; neither substitutes for the other.
#[test]
fn the_two_user_refreshes_keep_their_recorded_projections() {
    use crate::user_reader::{USER_BY_ID_REFRESH_QUERY, USER_ENTITY_BY_ID_QUERY};
    assert!(USER_BY_ID_REFRESH_QUERY.contains("AS users_id"));
    assert!(!USER_BY_ID_REFRESH_QUERY.to_uppercase().contains("LIMIT"));
    assert!(!USER_ENTITY_BY_ID_QUERY.contains("AS users_id"));
    assert!(!USER_ENTITY_BY_ID_QUERY.to_uppercase().contains("LIMIT"));
    let trigger = include_str!("../chat_trigger.rs");
    let trigger_production = trigger.split("#[cfg(test)]").next().expect("production");
    assert!(trigger_production.contains("user_entity_by_id"));
    assert!(!trigger_production.contains("get_by_id_refresh"));
    let send = include_str!("handle.rs");
    let send_production = send.split("#[cfg(test)]").next().expect("production");
    assert!(send_production.contains("get_by_id_refresh"));
}

#[tokio::test]
async fn device_rest_bot_misses_stay_on_the_session_transaction() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let cache: crate::task_skills::kinds::KindCacheStore<'_, _> =
        crate::task_skills::kinds::KindCacheStore::sql(&mysql);
    let team = json!({"spec":{"members":[{"botRef":{"name":"assistant","namespace":"default"}}]}});
    let mut sql = RecordingSql::default();
    let bots = resolution::resolve_team_bots_on(&mut sql, &cache, 17, &team)
        .await
        .unwrap();
    assert!(bots.bot_ids.is_empty());
    let row = resolve_first_available_bot(&cache, 17, &team, Some(&mut sql))
        .await
        .unwrap();
    assert!(row.is_none());
    let calls = sql.calls.lock().unwrap();
    assert_eq!(calls.len(), 4);
    assert_eq!(calls[..2], calls[2..]);
    assert!(mysql.queries().is_empty());
}

#[tokio::test]
async fn device_rest_bot_reads_use_the_deployment_index_and_data_cache() {
    use brz_redis::Redis;
    let lease = crate::sql_test_support::redis_lease::RedisLease::start().await;
    let redis = brz_redis::RedisService::single(&lease.address)
        .await
        .unwrap();
    redis
        .set("kind:v2:idx:personal:Bot:17:default:assistant", "42")
        .await
        .unwrap();
    redis
        .set(
            "kind:v2:data:Bot:42",
            json!({
                "id":42,"user_id":17,"kind":"Bot","name":"assistant","namespace":"default",
                "json":{"spec":{}},"is_active":true
            })
            .to_string(),
        )
        .await
        .unwrap();
    let mysql =
        brz_mysql::MysqlService::connect_lazy("mysql://test:test@127.0.0.1:1/test").unwrap();
    let mut app = crate::app_test_support::app(mysql);
    Arc::get_mut(&mut app).unwrap().redis = Some(redis.clone());
    assert!(
        handle::bot_reader(
            &app.mysql,
            &app.entity_resolvers,
            &app.erp,
            app.kind_cache_redis.as_ref(),
            true
        )
        .kind_store()
        .redis
        .is_none()
    );
    Arc::get_mut(&mut app).unwrap().kind_cache_redis = Some(redis);
    assert!(
        handle::bot_reader(
            &app.mysql,
            &app.entity_resolvers,
            &app.erp,
            app.kind_cache_redis.as_ref(),
            false
        )
        .kind_store()
        .redis
        .is_none()
    );
    let cache = handle::bot_reader(
        &app.mysql,
        &app.entity_resolvers,
        &app.erp,
        app.kind_cache_redis.as_ref(),
        true,
    );
    let mut sql = RecordingSql::default();
    let team = json!({"spec":{"members":[{"botRef":{"name":"assistant","namespace":"default"}}]}});
    let bots = resolution::resolve_team_bots_on(&mut sql, &cache, 17, &team)
        .await
        .unwrap();
    assert_eq!(bots.bot_ids, [42]);
    let bot = resolve_first_available_bot(&cache, 17, &team, Some(&mut sql))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bot.id, 42);
    assert_eq!(bot.is_active, 1);
    assert!(sql.calls.lock().unwrap().is_empty());
}
