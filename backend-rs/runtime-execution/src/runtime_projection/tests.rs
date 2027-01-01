// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the runtime projection module.

use std::sync::{Arc, Mutex};

use brz_mysql::{FromMysqlRow, MysqlArgs, MysqlError, MysqlExecution};

use super::*;
use crate::loop_tasks::loop_repository::EXECUTION_COLUMNS;
use crate::sql_support::StatementArg;

#[test]
fn statements_bind_every_value_instead_of_inlining_literals() {
    let statement = execution_statement(2, 1, true, true);
    assert_eq!(statement.matches(" AS loop_item_executions_").count(), 30);
    assert!(statement.contains("runtime_instance_id AS loop_item_executions_runtime_instance_id"));
    assert!(statement.contains("runtime_device_id IN (?, ?)"));
    assert!(statement.contains("runtime_task_id IN (?)"));
    assert!(statement.contains("executor_owner_user_id = ?"));
    assert!(!statement.contains("'d30dc060"));
    let streaming = streaming_candidate_statement(1);
    assert!(streaming.contains("runtime_device_id IN (?)"));
    assert!(streaming.contains("runtime_task_id = ?"));
}

#[test]
fn quoted_task_ids_cannot_reach_the_sql_text() {
    let statement = execution_statement(1, 1, false, true);
    assert!(!statement.contains("runtime_task_id = '"));
    let args = execution_args(&["a'b".to_owned()], &["c'd".to_owned()], None);
    assert_eq!(args.len(), 2);
}

/// `_streaming_activity_for_runtime` filters `metadata_json["kind"]`
/// (`project_chat/service.py:1610-1614`): an unset kind passes, a
/// `task_ai_subagent` kind is filtered out, and any other kind passes. The
/// `CASE ... WHEN 'null' THEN NULL` wrapper keeps a stored JSON string
/// `"null"` distinct from a stored JSON `null` while both read as unset.
#[test]
fn the_streaming_candidate_filters_the_metadata_kind_after_sender_type() {
    let statement = streaming_candidate_statement(1);
    let collapsed = statement.split_whitespace().collect::<Vec<_>>().join(" ");
    // Placement follows the recorded clause order: sender_type, metadata
    // kind, then status.
    let sender = collapsed
        .find("project_chat_messages.sender_type = 'agent'")
        .expect("sender_type clause");
    let kind = collapsed
        .find("CASE JSON_EXTRACT(project_chat_messages.metadata, '$.\\\"kind\\\"')")
        .expect("metadata kind clause");
    let status = collapsed
        .find("project_chat_messages.status IN ('pending', 'streaming')")
        .expect("status clause");
    assert!(sender < kind && kind < status, "{collapsed}");
    // The unset branch passes (`IS NULL`), the subagent kind is filtered out.
    assert!(collapsed.contains("END IS NULL"), "{collapsed}");
    assert!(
        collapsed.contains("END != 'task_ai_subagent'"),
        "{collapsed}"
    );
    // The string `"null"` is normalized to SQL NULL by the CASE wrapper, so it
    // cannot be confused with a stored JSON null, and both count as unset.
    assert_eq!(
        collapsed.matches("WHEN 'null' THEN NULL").count(),
        2,
        "{collapsed}"
    );
    assert_eq!(
        collapsed
            .matches(
                "ELSE JSON_UNQUOTE(JSON_EXTRACT(project_chat_messages.metadata, '$.\\\"kind\\\"'))"
            )
            .count(),
        2,
        "{collapsed}"
    );
    // The primary-key comparison stays `= ?` (the Source uses `==`).
    assert!(collapsed.contains("runtime_task_id = ?"), "{collapsed}");
}

#[test]
fn terminal_events_normalize_like_the_source() {
    let completed = json!({"data": {"status": "completed"}});
    assert_eq!(
        terminal_status("response.created", &completed),
        Some("completed")
    );
    // `cancel_requested` normalizes to `cancelrequested`, which is not a
    // cancelled status, so the event family decides.
    let cancel_requested = json!({"data": {"status": "cancel_requested"}});
    assert_eq!(
        terminal_status("response.incomplete", &cancel_requested),
        Some("failed")
    );
    let cancelled = json!({"data": {"status": "cancelled"}});
    assert_eq!(
        terminal_status("response.incomplete", &cancelled),
        Some("cancelled")
    );
    assert_eq!(
        terminal_status("response.incomplete", &json!({})),
        Some("failed")
    );
    assert_eq!(
        terminal_status("response.completed", &json!({})),
        Some("completed")
    );
    assert_eq!(
        terminal_status("runtime.task.cancelled", &json!({})),
        Some("cancelled")
    );
    assert_eq!(terminal_status("response.block.created", &json!({})), None);
}

#[test]
fn the_event_sequence_uses_python_int_coercion() {
    assert_eq!(event_seq(&json!({"eventSeq": 3})), Some(3));
    assert_eq!(event_seq(&json!({"eventSeq": "4"})), Some(4));
    assert_eq!(event_seq(&json!({"eventSeq": 0})), None);
    assert_eq!(event_seq(&json!({"eventSeq": true})), None);
    assert_eq!(event_seq(&json!({})), None);
}

#[test]
fn partial_output_is_never_a_failure_or_cancellation_reason() {
    use super::lifecycle::notification_text;
    let payload = serde_json::json!({"text":"partial","data":{"error":{"message":"设备离线","trace":"private"}}});
    assert_eq!(
        notification_text("failed", &runtime_identity(payload).for_issue()).as_deref(),
        Some("设备离线")
    );
    assert_eq!(
        notification_text(
            "cancelled",
            &runtime_identity(json!({"text":"partial"})).for_issue()
        ),
        None
    );
}

#[test]
fn the_final_text_prefers_the_runtime_value() {
    let payload = json!({"data": {"value": "answer", "text": "other","response":{"output":[
        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"partial"}]}
    ]}}});
    assert_eq!(final_text(&payload).as_deref(), Some("answer"));
    let payload = json!({"data": {"response": {"output": []}}});
    assert_eq!(final_text(&payload), None);
}

#[test]
fn completed_response_reads_assistant_output_and_preserves_an_explicit_empty_reply() {
    let mut payload = json!({
        "event":"response.completed",
        "data":{"type":"response.completed","response":{
            "status":"completed",
            "output":[
                {"type":"reasoning","content":[{"type":"output_text","text":"hidden"}]},
                {"type":"message","role":"user","content":[{"type":"output_text","text":"input"}]},
                {"type":"message","role":"assistant","content":[
                    {"type":"output_text","text":"Verified "},
                    {"type":"output_text","text":"the original Issue."},
                    {"type":"input_text","text":"excluded"}
                ]}
            ]
        }}
    });
    assert_eq!(
        final_text(&payload).as_deref(),
        Some("Verified the original Issue.")
    );
    payload["data"]["response"]["output"][2]["content"] = json!([{"type":"output_text","text":""}]);
    assert_eq!(final_text(&payload).as_deref(), Some(""));
}

/// A transaction that records every read's collapsed SQL and argument count.
#[derive(Clone, Default)]
struct RecordingTransaction {
    queries: Arc<Mutex<Vec<(String, usize)>>>,
    record_writes: bool,
}

impl RecordingTransaction {
    fn queries(&self) -> Vec<(String, usize)> {
        self.queries.lock().unwrap().clone()
    }

    fn record<S: AsRef<str>, A: MysqlArgs>(&mut self, sql: S, args: &A) {
        let collapsed = sql
            .as_ref()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        self.queries.lock().unwrap().push((collapsed, args.len()));
    }
}

impl MysqlTransaction for RecordingTransaction {
    async fn execute<S, A>(&mut self, sql: S, args: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        if self.record_writes {
            self.record(sql, &args);
        }
        Ok(MysqlExecution {
            rows_affected: u64::from(self.record_writes),
            last_insert_id: 0,
        })
    }

    async fn fetch_optional<S, A, T>(&mut self, sql: S, args: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql, &args);
        Ok(None)
    }

    async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        Err(MysqlError::RowNotFound)
    }

    fn fetch<'a, S, A, T>(
        &'a mut self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
    where
        S: AsRef<str> + Send + 'a,
        A: MysqlArgs + Send + 'a,
        T: FromMysqlRow + Send + 'a,
    {
        futures_util::stream::empty()
    }

    async fn fetch_all<S, A, T>(&mut self, sql: S, args: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql, &args);
        Ok(Vec::new())
    }
}

fn runtime_identity(payload: Value) -> RuntimeIdentity<'static> {
    let payload = Box::leak(Box::new(payload));
    RuntimeIdentity {
        event_name: "response.block.created",
        runtime_task_id: "runtime-958444342".to_owned(),
        payload,
    }
}

#[test]
fn runtime_event_uses_the_source_turn_scope_for_private_discussions() {
    assert!(
        runtime_identity(json!({"conversationContext": "private_discussion"}))
            .is_private_discussion()
    );
    assert!(
        !runtime_identity(json!({"data": {"conversationContext": "private_discussion"}}))
            .is_private_discussion()
    );
    assert!(!runtime_identity(json!({})).is_private_discussion());
}

#[test]
fn only_a_true_ordinary_execution_miss_can_be_reused() {
    use super::execution_lookup::can_reuse_miss;

    let mut identity = runtime_identity(json!({}));
    assert!(can_reuse_miss(&identity, None));
    // A case-insensitive SQL match can be discarded by the later Rust comparison.
    let filtered = execution_row(Some("Runtime-958444342"), "{}");
    assert!(!can_reuse_miss(&identity, Some(&filtered)));
    for event in [
        "runtime.turn.updated",
        "response.created",
        "response.completed",
    ] {
        identity.event_name = event;
        assert!(!can_reuse_miss(&identity, None), "{event}");
    }
    identity.event_name = "response.block.created";
    identity.runtime_task_id.push_str("-manager-initial");
    assert!(!can_reuse_miss(&identity, None));
}

#[tokio::test]
async fn a_projection_reuses_the_owner_scoped_execution_read() {
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let identity = runtime_identity(json!({"taskId": "runtime-958444342"}));
    let (projected, _) = project_in_transaction(
        &mut transaction,
        &crate::TestActivities,
        3246,
        "d30dc060-a1e9-40d6-bbfe-9cecf790f04d",
        &identity,
    )
    .await
    .expect("the projection runs");
    assert!(projected.is_none());

    let queries = recorder.queries();
    let statements = queries
        .iter()
        .map(|(sql, _)| sql.as_str())
        .collect::<Vec<_>>();
    assert_eq!(queries.len(), 5, "{statements:#?}");
    assert!(statements[0].contains("FROM kinds"));
    assert!(!statements[0].contains("AND kinds.id"));
    assert!(statements[1].contains("FROM loop_item_executions"));
    assert!(statements[1].contains("executor_owner_user_id = ?"));
    assert!(statements[2].contains("FROM project_chat_messages"));
    assert!(statements[3].contains("FROM kinds"));
    assert!(statements[4].contains("FROM loop_item_executions"));
    assert!(statements[4].contains("executor_owner_user_id = ?"));
    assert!(!statements[4].to_uppercase().contains("LIMIT"));
    // The owned-device listing inlines its owner id as one text `COM_QUERY`,
    // so the plain listing carries no bound arguments.
    assert_eq!(
        queries.iter().map(|(_, args)| *args).collect::<Vec<_>>(),
        vec![0, 3, 2, 0, 3]
    );
}

#[tokio::test]
async fn a_record_route_without_its_row_returns_none_before_the_stream() {
    // `project_runtime_event` resolves the owned device for an App record
    // route (`project_chat/service.py:1252-1262`); when the record row is
    // missing it returns `None` before the streaming lookup. The execution
    // helper's submitted fallback is a separate path and must not be merged
    // with it.
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let identity = runtime_identity(json!({"taskId": "runtime-958444342"}));
    let (projected, _) = project_in_transaction(
        &mut transaction,
        &crate::TestActivities,
        3246,
        "app-record-268663",
        &identity,
    )
    .await
    .expect("the projection runs");
    assert!(projected.is_none());
    let queries = recorder.queries();
    assert_eq!(queries.len(), 3, "{queries:?}");
    assert!(queries[1].0.contains("FROM loop_item_executions"));
    assert!(queries[1].0.contains("executor_owner_user_id = ?"));
    // The execution lookup and chat projection both narrow device reads to
    // the owner and record ID.
    for index in [0, 2] {
        assert!(
            queries[index].0.contains("FROM kinds"),
            "{}",
            queries[index].0
        );
        assert!(
            queries[index].0.contains("AND kinds.id = ?"),
            "{}",
            queries[index].0
        );
        assert_eq!(queries[index].1, 2, "{:?}", queries[index]);
    }
    // The missing record row stops the chat projection before its streaming
    // candidate query.
    assert!(
        queries
            .iter()
            .all(|(sql, _)| !sql.contains("project_chat_messages")),
        "{:?}",
        queries
    );
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let mut identity = runtime_identity(json!({"taskId":"runtime-958444342"}));
    identity.event_name = "runtime.turn.updated";
    let (projected, effects) = project_in_transaction(
        &mut transaction,
        &crate::TestActivities,
        3246,
        "app-record-268663",
        &identity,
    )
    .await
    .unwrap();
    assert!(projected.is_none() && effects.matched.is_none());
    let queries = recorder.queries();
    assert_eq!(queries.len(), 1, "{queries:?}");
    assert!(queries[0].0.contains("FROM kinds"));
    assert!(queries[0].0.contains("AND kinds.id = ?"));
    assert_eq!(queries[0].1, 2);
}

#[test]
fn the_record_route_aliases_keep_the_source_order_and_dedup() {
    let device = DeviceKindRow {
        id: 268663,
        name: "electron-x".to_owned(),
        json: json!({
            "spec": {
                "deviceType": "app",
                "deviceId": "electron-x",
                "appDeviceId": "electron-x",
            }
        }),
    };
    let canonical = device_identity_ids(&device);
    assert_eq!(
        record_route_aliases(&canonical, "app-record-268663"),
        vec!["app-record-268663".to_owned(), "electron-x".to_owned()]
    );
    assert_eq!(canonical, ["app-record-268663", "electron-x"]);
    assert_eq!(
        record_route_aliases(&canonical, "app-record-0268663"),
        ["app-record-0268663", "app-record-268663", "electron-x"]
    );
}

#[test]
fn runtime_observation_replaces_unset_start_and_preserves_real_start() {
    let mut row = execution_row(None, "{}");
    let now = chrono::DateTime::from_timestamp(1_780_000_000, 0)
        .unwrap()
        .naive_utc();
    assert_eq!(row.observed_start(now), now);
    for sentinel in [0, 1] {
        row.started_at = chrono::DateTime::from_timestamp(sentinel, 0).map(|at| at.naive_utc());
        assert_eq!(row.observed_start(now), now);
    }
    let started = now - chrono::Duration::seconds(30);
    row.started_at = Some(started);
    assert_eq!(row.observed_start(now), started);
}

fn execution_row(runtime_task_id: Option<&str>, payload: &str) -> ExecutionRow {
    ExecutionRow {
        id: 41,
        loop_item_id: Some("issue-1".into()),
        cloud_project_id: Some("project-1".into()),
        executor_owner_user_id: Some(3),
        agent_id: Some(String::new()),
        team_id: Some(0),
        automation_run_id: Some("run-1".into()),
        execution_environment: Some("cloud".into()),
        execution_device_id: Some("device-1".into()),
        assigner_user_id: Some(3),
        status: Some("running".into()),
        priority_weight: Some(20),
        started_at: None,
        attempt_no: Some(1),
        execution_scope: Some("scope-1".into()),
        observed_state: Some("accepted".into()),
        start_requested_at: None,
        last_event_seq: None,
        termination_reason: None,
        retry_attempt: Some(0),
        max_retries: Some(1),
        execution_note: Some(String::new()),
        approval_status: Some(String::new()),
        approved_by_user_id: None,
        approved_at: None,
        runtime_instance_id: Some("instance-1".into()),
        runtime_device_id: Some("app-record-267161".into()),
        runtime_task_id: runtime_task_id.map(str::to_owned),
        execution_payload: Some(payload.to_owned()),
        version: Some(1),
    }
}

#[test]
fn terminal_lookup_accepts_only_progress_for_the_same_member_attempt() {
    use super::execution_lookup::can_finish_lookup;

    let mut intent = json!({"origin_context":{"dispatch_role":"member","dispatch_id":"group"}});
    let before = execution_row(Some("task"), &intent.to_string());
    let mut locked = before.clone();
    locked.version = Some(2);
    intent["origin_context"]["public_output_execution_id"] = json!(41);
    locked.execution_payload = Some(intent.to_string());
    assert!(can_finish_lookup(&before, &locked));
    for changed in [
        ExecutionRow {
            attempt_no: Some(2),
            ..locked.clone()
        },
        ExecutionRow {
            last_event_seq: Some(7),
            ..locked.clone()
        },
        ExecutionRow {
            status: Some("cancel_requested".into()),
            ..locked.clone()
        },
    ] {
        assert!(!can_finish_lookup(&before, &changed));
    }
    intent["origin_context"]["public_output_execution_id"] = json!(42);
    locked.execution_payload = Some(intent.to_string());
    assert!(!can_finish_lookup(&before, &locked));
    intent["origin_context"]["public_output_execution_id"] = json!(41);
    intent["origin_context"]["dispatch_id"] = json!("other");
    locked.execution_payload = Some(intent.to_string());
    assert!(!can_finish_lookup(&before, &locked));
}

#[test]
fn claim_ack_and_first_member_reply_each_account_for_one_version() {
    use super::execution_lookup::can_finish_lookup;

    let mut intent = json!({"origin_context":{"dispatch_role":"member"}});
    let mut before = execution_row(Some("task"), &intent.to_string());
    before.status = Some("claimed".into());
    before.observed_state = Some("unconfirmed".into());
    let mut locked = before.clone();
    locked.observed_state = Some("accepted".into());
    intent["origin_context"]["public_output_execution_id"] = json!(before.id);
    locked.execution_payload = Some(intent.to_string());
    locked.version = Some(3);
    assert!(can_finish_lookup(&before, &locked));
    locked.version = Some(2);
    assert!(!can_finish_lookup(&before, &locked));
    locked.version = Some(3);
    locked.observed_state = before.observed_state.clone();
    assert!(!can_finish_lookup(&before, &locked));
}

#[test]
fn only_the_same_execution_can_finish_a_reused_task() {
    let row = execution_row(Some("thread"), "{}");
    for (turn, request, expected) in [
        ("thread-execution-41", None, true),
        ("thread-execution-40", None, false),
        ("native", Some("thread-execution-40"), false),
        ("native", Some("other-execution-41"), false),
        ("native", Some("thread-execution-41"), true),
        ("native", None, true),
    ] {
        let payload = json!({"subtaskId":turn, "data":{"requestTurnId":request}});
        let identity = RuntimeIdentity {
            event_name: "response.completed",
            runtime_task_id: "thread".into(),
            payload: &payload,
        };
        assert_eq!(
            super::execution_lookup::matches_claim_turn(&row, &identity),
            expected
        );
    }
}

#[test]
fn only_the_same_claim_can_finish_after_an_acknowledgement() {
    use super::execution_lookup::can_finish_lookup;

    let mut before = execution_row(Some("task"), "{}");
    before.status = Some("claimed".into());
    before.observed_state = Some("unconfirmed".into());
    let mut current = before.clone();
    current.version = Some(2);
    current.observed_state = Some("accepted".into());
    assert!(can_finish_lookup(&before, &current));
    for changed in [
        ExecutionRow {
            status: Some("cancel_requested".into()),
            ..current.clone()
        },
        ExecutionRow {
            last_event_seq: Some(5),
            ..current.clone()
        },
        ExecutionRow {
            executor_owner_user_id: Some(8),
            ..current.clone()
        },
        ExecutionRow {
            attempt_no: Some(2),
            ..current.clone()
        },
        ExecutionRow {
            runtime_instance_id: Some("other".into()),
            ..current.clone()
        },
        ExecutionRow {
            version: Some(3),
            ..current.clone()
        },
        ExecutionRow {
            observed_state: Some("unconfirmed".into()),
            ..current
        },
    ] {
        assert!(!can_finish_lookup(&before, &changed));
    }
}

/// The default variant keeps the recorded `LIMIT 1` and binds the task id as
/// a one-element `IN` set, exactly like `runtime_task_id.in_(task_ids)`.
#[test]
fn the_default_variant_binds_the_task_set_with_limit() {
    let statement = execution_statement(2, 1, false, true);
    assert!(statement.contains("runtime_device_id IN (?, ?)"));
    assert!(statement.contains("runtime_task_id IN (?)"));
    assert!(statement.ends_with("ORDER BY loop_item_executions.id DESC \n LIMIT 1"));
    let args = execution_args(
        &["app-record-267161".to_owned(), "runtime-alias".to_owned()],
        &["runtime-151001115".to_owned()],
        None,
    );
    assert_eq!(args.len(), 3);
    assert!(matches!(args[2], StatementArg::Str(ref id) if id == "runtime-151001115"));
}

/// The `include_initial_manager` variant reads every candidate without
/// `LIMIT` and binds the manager base id next to the requested identity.
#[test]
fn the_manager_variant_reads_without_limit_and_expands_the_base_id() {
    let statement = execution_statement(1, 2, true, false);
    assert!(statement.contains("runtime_task_id IN (?, ?)"));
    assert!(statement.contains("executor_owner_user_id = ?"));
    assert!(!statement.to_uppercase().contains("LIMIT"));
    let task_ids = runtime_task_ids("runtime-9-manager-initial", true);
    assert_eq!(task_ids, vec!["runtime-9-manager-initial", "runtime-9"]);
    let args = execution_args(&["app-record-267161".to_owned()], &task_ids, Some(273));
    assert_eq!(args.len(), 4);
    assert!(matches!(args[3], StatementArg::Int(273)));
    assert_eq!(runtime_task_ids("runtime-9", true), vec!["runtime-9"]);
    assert_eq!(
        runtime_task_ids("runtime-9-manager-initial", false),
        vec!["runtime-9-manager-initial"]
    );
}

/// `include_initial_manager` keeps the first row whose runtime identity or
/// conversation identity equals the requested task; the manager suffix is
/// derived from `executor_kind = collaboration_group_dispatch`.
#[test]
fn the_manager_variant_matches_on_the_conversation_identity() {
    let payload = r#"{"runtime_selection":{"executor_kind":"collaboration_group_dispatch"}}"#;
    let group = execution_row(Some("runtime-9"), payload);
    assert_eq!(
        execution_conversation_task_id(&group),
        "runtime-9-manager-initial"
    );
    assert!(execution_matches_runtime_task(&group, "runtime-9"));
    assert!(execution_matches_runtime_task(
        &group,
        "runtime-9-manager-initial"
    ));
    assert!(!execution_matches_runtime_task(&group, "runtime-8"));
    let plain = execution_row(Some("runtime-9"), "{}");
    assert_eq!(execution_conversation_task_id(&plain), "runtime-9");
    assert!(execution_matches_runtime_task(&plain, "runtime-9"));
    assert!(!execution_matches_runtime_task(
        &plain,
        "runtime-9-manager-initial"
    ));
}

/// Thread metadata, Goal and lifecycle notifications are rejected before any
/// sequence or terminal handling, exactly like Source's first rule.
#[test]
fn goal_thread_and_turn_events_never_bind_the_execution() {
    for event in [
        "runtime.goal.created",
        "runtime.goal.updated",
        "thread/started",
        "runtime.turn.updated",
    ] {
        assert!(non_binding_runtime_event(event), "{event}");
    }
    for event in [
        "response.created",
        "runtime.turn.started",
        "response.completed",
    ] {
        assert!(!non_binding_runtime_event(event), "{event}");
    }
}

#[tokio::test]
async fn child_activity_advances_the_sequence_without_binding_its_turn() {
    let mut transaction = RecordingTransaction {
        record_writes: true,
        ..Default::default()
    };
    let mut row = execution_row(Some("runtime-9"), "{}");
    row.last_event_seq = Some(5);
    let child = json!({"eventSeq": 10, "subtaskId": "child-turn"});
    let child = RuntimeIdentity {
        event_name: "response.subagent.activity",
        runtime_task_id: "runtime-9".into(),
        payload: &child,
    };
    let mut messages = Vec::new();
    let updated = handle_runtime_event(
        &mut transaction,
        &crate::TestActivities,
        &row,
        &child,
        &mut messages,
    )
    .await
    .unwrap()
    .expect("sequenced child activity advances the aggregate watermark");
    assert_eq!(updated.last_event_seq, Some(10));
    assert_eq!(updated.status, row.status);
    assert_eq!(updated.version, row.version);
    assert!(messages.is_empty());
    assert_eq!(transaction.queries().len(), 1);
    assert!(
        transaction.queries()[0]
            .0
            .starts_with("UPDATE loop_item_executions SET last_event_seq=? WHERE")
    );

    let completion = json!({"eventSeq": 8, "subtaskId": "previous-turn"});
    let completion = RuntimeIdentity {
        event_name: "response.completed",
        runtime_task_id: "runtime-9".into(),
        payload: &completion,
    };
    assert!(
        handle_runtime_event(
            &mut transaction,
            &crate::TestActivities,
            &updated,
            &completion,
            &mut messages,
        )
        .await
        .unwrap()
        .is_none()
    );
    assert_eq!(transaction.queries().len(), 1);
}

/// `_open_activity_from_execution`'s read carries the socket call's owner and
/// every resolved device alias, without `LIMIT` (`service.py:987`, `:1637`).
#[test]
fn the_open_activity_fallback_binds_the_owner_and_every_alias() {
    let device_ids = vec![
        "app-record-267161".to_owned(),
        "electron-267161".to_owned(),
        "runtime-151001115".to_owned(),
    ];
    let task_ids = runtime_task_ids("runtime-151001115", true);
    let statement = execution_statement(device_ids.len(), task_ids.len(), true, false);
    assert!(
        statement.contains("runtime_device_id IN (?, ?, ?)"),
        "{statement}"
    );
    assert!(statement.contains("runtime_task_id IN (?)"), "{statement}");
    assert!(
        statement.contains("executor_owner_user_id = ?"),
        "{statement}"
    );
    assert!(!statement.to_uppercase().contains("LIMIT"), "{statement}");
    let args = execution_args(&device_ids, &task_ids, Some(273));
    assert_eq!(args.len(), 5);
    assert!(matches!(args[3], StatementArg::Str(ref id) if id == "runtime-151001115"));
    assert!(matches!(args[4], StatementArg::Int(273)));
}

/// Non-binding events still attempt chat recovery without reading an
/// execution that cannot consume the event.
#[tokio::test]
async fn goal_thread_and_turn_events_only_read_the_chat_recovery_execution() {
    for event in [
        "runtime.goal.updated",
        "thread/metadata",
        "runtime.turn.updated",
    ] {
        let recorder = RecordingTransaction::default();
        let mut transaction = recorder.clone();
        let mut identity = runtime_identity(json!({"taskId": "runtime-958444342"}));
        identity.event_name = event;
        let (projected, effects) = project_in_transaction(
            &mut transaction,
            &crate::TestActivities,
            3246,
            "d30dc060-a1e9-40d6-bbfe-9cecf790f04d",
            &identity,
        )
        .await
        .expect("the projection runs");
        assert!(projected.is_none(), "{event}");
        assert!(effects.matched.is_none(), "{event}");
        assert!(effects.settled_reply.is_none(), "{event}");
        let queries = recorder.queries();
        let statements = queries
            .iter()
            .map(|(sql, _)| sql.as_str())
            .collect::<Vec<_>>();
        assert_eq!(queries.len(), 3, "{event}: {statements:#?}");
        assert!(
            statements[0].contains("FROM project_chat_messages"),
            "{event}"
        );
        assert!(statements[1].contains("FROM kinds"), "{event}");
        assert!(
            statements[2].contains("FROM loop_item_executions"),
            "{event}"
        );
        // The device query inlines its numeric owner, while the execution query binds it.
        assert!(
            statements[1].contains("kinds.user_id = 3246 AND"),
            "{event}"
        );
        assert!(statements[2].contains("executor_owner_user_id = ?"));
        assert_eq!(
            queries.iter().map(|(_, args)| *args).collect::<Vec<_>>(),
            vec![2, 0, 3],
            "{event}"
        );
    }
}

/// One `project_chat_messages` row for the completion-identity tests.
fn completed_message(
    metadata: Value,
    status: &str,
    trigger: &str,
    project: &str,
    task: &str,
) -> Message {
    let at = chrono::NaiveDate::from_ymd_opt(1970, 1, 1)
        .expect("valid date")
        .and_hms_opt(0, 0, 0)
        .expect("valid time");
    Message {
        id: 1,
        message_id: "message-1".to_owned(),
        client_message_id: String::new(),
        project_id: project.to_owned(),
        task_id: task.to_owned(),
        sender_type: "agent".to_owned(),
        sender_id: "user-1".to_owned(),
        sender_name: "user".to_owned(),
        message_type: "text".to_owned(),
        content: "final".to_owned(),
        metadata: brz_mysql::Json(metadata),
        trigger_message_id: trigger.to_owned(),
        reply_to_message_id: String::new(),
        thread_root_message_id: String::new(),
        agent_id: String::new(),
        runtime_device_id: "device-1".to_owned(),
        runtime_task_id: "runtime-1".to_owned(),
        status: status.to_owned(),
        created_at: at,
        updated_at: at,
    }
}

/// The discovery statements keep the Source's clause order and only add the
/// completed status and `FOR UPDATE` for the post-discovery reload.
#[test]
fn the_completion_discovery_statements_match_the_source_filters() {
    let bound = super::activity::activity_statement(
        2,
        "project_chat_messages.trigger_message_id",
        false,
        false,
    );
    assert!(
        bound.starts_with(&format!("SELECT {} ", super::activity::ACTIVITY_COLUMNS)),
        "{bound}"
    );
    assert!(!bound.contains("SELECT *"), "{bound}");
    assert!(bound.contains("runtime_device_id IN (?, ?)"), "{bound}");
    assert!(bound.contains("runtime_task_id = ?"), "{bound}");
    assert!(bound.contains("sender_type = 'agent'"), "{bound}");
    assert!(
        bound.contains("project_chat_messages.deleted_at"),
        "{bound}"
    );
    assert!(!bound.contains("status = 'completed'"), "{bound}");
    assert!(!bound.contains("FOR UPDATE"), "{bound}");

    let locked = super::activity::activity_statement(
        1,
        "project_chat_messages.trigger_message_id",
        true,
        true,
    );
    assert!(locked.contains("status = 'completed'"), "{locked}");
    assert!(locked.trim_end().ends_with("FOR UPDATE"), "{locked}");
}

/// `_matches_completion_identity`: the bound turn wins, a different bound turn
/// never falls back to the trigger identity, and the unbound request-turn and
/// trigger identities are the only fallbacks.
#[test]
fn the_completion_identity_matches_the_source_predicates() {
    use super::activity::completion_identity_matches;

    let turn = Some("turn-1");
    let bound = completed_message(
        json!({"runtime_turn_id": "turn-1"}),
        "completed",
        "",
        "project-1",
        "task-1",
    );
    assert!(completion_identity_matches(&bound, turn, None, None));

    let other = completed_message(
        json!({"runtime_turn_id": "turn-2"}),
        "completed",
        "",
        "project-1",
        "task-1",
    );
    assert!(!completion_identity_matches(&other, turn, None, None));
    let other_with_trigger = completed_message(
        json!({"runtime_turn_id": "turn-2"}),
        "completed",
        "client-1",
        "project-1",
        "task-1",
    );
    assert!(!completion_identity_matches(
        &other_with_trigger,
        turn,
        Some("client-1"),
        None
    ));

    let unbound = completed_message(
        json!({"execution_id": 7, "runtime_completed_at": "2026-01-01T00:00:00Z"}),
        "completed",
        "client-1",
        "project-1",
        "task-1",
    );
    assert!(completion_identity_matches(
        &unbound,
        turn,
        Some("client-1"),
        None
    ));
    assert!(completion_identity_matches(
        &unbound,
        turn,
        None,
        Some("turn-1")
    ));
    let subagent = completed_message(
        json!({
            "execution_id": 7,
            "runtime_completed_at": "2026-01-01T00:00:00Z",
            "kind": "task_ai_subagent",
        }),
        "completed",
        "client-1",
        "project-1",
        "task-1",
    );
    assert!(!completion_identity_matches(
        &subagent,
        turn,
        Some("client-1"),
        None
    ));
    let streaming = completed_message(json!({}), "streaming", "", "project-1", "task-1");
    assert!(!completion_identity_matches(&streaming, turn, None, None));
    assert!(!completion_identity_matches(&bound, None, None, None));
}

/// `_runtime_event_is_stale` / `_record_runtime_sequence` keep the durable
/// sequence in the activity metadata as a string.
#[test]
fn the_runtime_event_sequence_guards_and_records_like_the_source() {
    use super::activity::{record_runtime_sequence, runtime_event_is_stale};

    let mut row = completed_message(
        json!({"runtime_event_sequence": "5"}),
        "completed",
        "",
        "project-1",
        "task-1",
    );
    assert!(runtime_event_is_stale(&row, Some(5), false));
    assert!(!runtime_event_is_stale(&row, Some(5), true));
    assert!(runtime_event_is_stale(&row, Some(4), false));
    assert!(!runtime_event_is_stale(&row, Some(6), false));
    assert!(!runtime_event_is_stale(&row, None, false));

    assert!(record_runtime_sequence(&mut row, Some(6)));
    assert_eq!(row.metadata.0["runtime_event_sequence"], json!("6"));
    assert!(!record_runtime_sequence(&mut row, Some(4)));
    assert_eq!(row.metadata.0["runtime_event_sequence"], json!("6"));
}

/// The `response.completed` discovery runs before the streaming fallback and
/// keeps the Source's `runtime_turn_id` + `trigger_message_id` pair.
#[tokio::test]
async fn response_completed_discovers_the_turn_activity_before_the_stream() {
    let recorder = RecordingTransaction::default();
    let mut transaction = recorder.clone();
    let payload = Box::leak(Box::new(json!({
        "taskId": "runtime-958444342",
        "subtaskId": "01a1ab02-e188-77e3-89e7-526affcbac2c",
        "clientUserMessageId": "queued-runtime-pane-1793870454285-0",
        "eventSeq": 9,
        "data": {"value": "final text"},
    })));
    let identity = RuntimeIdentity {
        event_name: "response.completed",
        runtime_task_id: "runtime-958444342".to_owned(),
        payload,
    };
    let projected = project_runtime_event(
        &mut transaction,
        &crate::TestActivities,
        ChatLookup::Deferred(3246, "fixture-device", None),
        &identity.for_issue(),
        false,
        &mut Vec::new(),
    )
    .await
    .expect("the projection runs");
    assert!(projected.is_none());

    let queries = recorder.queries();
    let statements: Vec<&str> = queries.iter().map(|(sql, _)| sql.as_str()).collect();
    assert_eq!(queries.len(), 6, "{statements:#?}");
    // 1. the bound runtime_turn_id discovery, 2. its trigger fallback,
    // 3. the reconciled identity read, 4. the reconciled completed-execution
    // scan, 5. the streaming candidate, 6. its fallback execution read.
    // The latter shares the same owner alias read.
    // The discovery reads the Source's exact 22-column projection, not `*`.
    assert!(
        statements[0].starts_with(&format!("SELECT {} ", super::activity::ACTIVITY_COLUMNS)),
        "{}",
        statements[0]
    );
    assert_eq!(
        statements[0].matches(" AS project_chat_messages_").count(),
        22,
        "the Source projects 22 columns: {}",
        statements[0]
    );
    assert!(
        statements[0].contains(
            "project_chat_messages.runtime_activity_key AS \
             project_chat_messages_runtime_activity_key, \
             project_chat_messages.status AS project_chat_messages_status, \
             project_chat_messages.created_at AS project_chat_messages_created_at, \
             project_chat_messages.updated_at AS project_chat_messages_updated_at, \
             project_chat_messages.deleted_at AS project_chat_messages_deleted_at FROM"
        ),
        "the Source's tail column order: {}",
        statements[0]
    );
    assert!(!statements[0].contains("SELECT *"));
    assert!(
        statements[0].contains("'$.\\\"runtime_turn_id\\\"'"),
        "{}",
        statements[0]
    );
    assert!(!statements[0].contains("status = 'completed'"));
    assert!(!statements[0].contains("FOR UPDATE"));
    assert_eq!(queries[0].1, 3, "one device alias, the task, the turn");
    assert!(
        statements[1].contains("project_chat_messages.trigger_message_id = ?"),
        "{}",
        statements[1]
    );
    assert!(
        statements[1].starts_with(&format!("SELECT {} ", super::activity::ACTIVITY_COLUMNS)),
        "the trigger fallback keeps the same projection: {}",
        statements[1]
    );
    assert!(
        statements[2].contains("FROM kinds"),
        "reconciled identity read: {}",
        statements[2]
    );
    // #362 reuses the already-verified 44-column execution projection, in
    // Source order.
    assert!(
        statements[3].starts_with(&format!("SELECT {EXECUTION_COLUMNS} ")),
        "{}",
        statements[3]
    );
    assert_eq!(
        statements[3].matches(" AS loop_item_executions_").count(),
        44,
        "the shared execution read projects 44 columns"
    );
    assert!(
        statements[3].contains("loop_item_executions.status = 'completed'"),
        "{}",
        statements[3]
    );
    assert!(
        statements[3].contains("loop_item_executions.executor_owner_user_id = ?"),
        "{}",
        statements[3]
    );
    assert!(
        statements[3].ends_with("ORDER BY loop_item_executions.id DESC"),
        "{}",
        statements[3]
    );
    assert_eq!(queries[3].1, 3, "one device alias, the task, the owner");
    assert!(
        statements[4].starts_with("SELECT project_chat_messages.id AS project_chat_messages_id"),
        "{}",
        statements[4]
    );
    assert!(
        statements[4].contains("status IN ('pending', 'streaming')"),
        "{}",
        statements[4]
    );
    assert!(statements[5].contains("FROM loop_item_executions"));
    assert!(statements[5].contains("executor_owner_user_id = ?"));
    assert!(!statements[5].to_uppercase().contains("LIMIT"));
    assert_eq!(queries[5].1, 3);
}

/// One activity whose content is the reconciled placeholder, so the
/// `reconciled_activity_for_runtime` content gate passes.
fn reconciled_message(metadata: Value) -> Message {
    let mut row = completed_message(metadata, "completed", "", "project-1", "issue-1");
    row.content = "Runtime reconciled".to_owned();
    row
}

#[test]
fn streaming_chunks_preserve_execution_identity_without_a_prior_client_snapshot() {
    let mut row = completed_message(
        json!({"kind":"task_ai_response","execution_id":42,"runtime_turn_id":"reply-turn","run_status":"starting","runtime_event_seq":9}),
        "pending",
        "",
        "project-1",
        "issue-1",
    );
    row.content.clear();
    apply_delta(&mut row, "Live ");
    assert_eq!(row.status, "streaming");
    apply_delta(&mut row, "progress");
    let view = projected_delta_view(&row, "progress");
    assert_eq!(row.content, "Live progress");
    assert_eq!(view["status"], "streaming");
    assert_eq!(view["content"], "progress");
    assert_eq!(view["metadata"]["kind"], "task_ai_response");
    assert_eq!(view["metadata"]["execution_id"], 42);
    assert_eq!(view["metadata"]["runtime_turn_id"], "reply-turn");
    assert_eq!(view["metadata"]["run_status"], "running");
    assert_eq!(view["metadata"]["runtime_event_seq"], 9);
    assert_eq!(view["metadata"]["contentMode"], "delta");
    assert_eq!(projected_view(&row)["metadata"], row.metadata.0);
}

/// `reconciled_activity_for_runtime` returns the genuinely linked activity
/// when the activity's bound turn matches, or when an unbound activity's
/// execution turn matches; every other shape is refused.
#[test]
fn reconciled_candidate_returns_the_real_linked_activity() {
    use super::activity::{is_subagent_activity, raw_execution_id_matches, reconciled_candidate};

    let execution = execution_row(Some("runtime-151001115"), "{}");
    let execution_turn = "runtime-151001115-execution-41";

    let bound = reconciled_message(json!({"runtime_turn_id": "turn-1", "execution_id": 41}));
    let found = reconciled_candidate(Some(bound), &execution, "turn-1")
        .expect("the bound turn returns the linked activity");
    assert_eq!(found.id, 1);
    assert_eq!(found.content, "Runtime reconciled");
    assert!(
        reconciled_candidate(
            Some(reconciled_message(json!({"runtime_turn_id": "turn-1"}))),
            &execution,
            "turn-2",
        )
        .is_none()
    );

    let unbound = reconciled_message(json!({"execution_id": 41}));
    assert!(reconciled_candidate(Some(unbound), &execution, execution_turn).is_some());
    assert!(
        reconciled_candidate(
            Some(reconciled_message(json!({"execution_id": 41}))),
            &execution,
            "other-turn",
        )
        .is_none()
    );

    // Non-completed rows and rows that already carry real content never match.
    let streaming = completed_message(
        json!({"runtime_turn_id": "turn-1"}),
        "streaming",
        "",
        "project-1",
        "issue-1",
    );
    assert!(reconciled_candidate(Some(streaming), &execution, "turn-1").is_none());
    let mut finished = reconciled_message(json!({"runtime_turn_id": "turn-1"}));
    finished.content = "real final text".to_owned();
    assert!(reconciled_candidate(Some(finished), &execution, "turn-1").is_none());
    assert!(reconciled_candidate(None, &execution, "turn-1").is_none());

    // The runtime-row scan skips subagent activities.
    let mut subagent = reconciled_message(json!({"kind": "task_ai_subagent"}));
    assert!(is_subagent_activity(&subagent));
    subagent.metadata = brz_mysql::Json(json!({"kind": "task_ai_parent"}));
    assert!(!is_subagent_activity(&subagent));

    // `_linked_activity` uses raw `==`, not `str()` equality.
    let numeric = reconciled_message(json!({"execution_id": 41}));
    assert!(raw_execution_id_matches(&numeric, 41));
    let text = reconciled_message(json!({"execution_id": "41"}));
    assert!(!raw_execution_id_matches(&text, 41));
}

#[path = "source_contract_tests.rs"]
mod source_contract_tests;

#[test]
fn only_manager_cancellation_propagates_to_its_dispatch() {
    for (task, status, expected) in [
        ("queue-6-manager-initial", "cancelled", true),
        ("queue-6-manager-initial", "completed", false),
        ("queue-6", "cancelled", false),
    ] {
        let envelope = json!({
            "event": if status == "cancelled" { "response.incomplete" } else { "response.completed" },
            "payload": { "taskId": task, "data": { "type": status } }
        });
        assert_eq!(
            RuntimeIdentity::parse(&envelope)
                .unwrap()
                .cancels_initial_manager(),
            expected
        );
    }
}

#[tokio::test]
async fn only_the_exact_admitted_comment_completion_creates_a_public_reply() {
    let mut execution = execution_row(
        Some("runtime-1"),
        r#"{"origin_context":{"comment_trigger_message_id":"trigger-1"}}"#,
    );
    execution.status = Some("completed".to_owned());
    execution.execution_scope = Some("comment:trigger-1".to_owned());
    let valid_event = json!({
        "subtaskId": "runtime-1-execution-41",
        "clientUserMessageId": "trigger-1",
        "data": {"response": {"output": [{
            "type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "public answer"}]
        }]}}
    });
    for (pointer, replacement) in [
        ("", Value::Null),
        ("/subtaskId", json!("runtime-1-execution-40")),
        ("/clientUserMessageId", json!("trigger-2")),
        ("/conversationContext", json!("private_discussion")),
        ("/data", json!({})),
    ] {
        let mut payload = valid_event.clone();
        if pointer == "/conversationContext" {
            payload["conversationContext"] = replacement;
        } else if !pointer.is_empty() {
            *payload.pointer_mut(pointer).unwrap() = replacement;
        }
        let identity = RuntimeIdentity {
            event_name: "response.completed",
            runtime_task_id: "runtime-1".to_owned(),
            payload: &payload,
        };
        let mut message = completed_message(
            json!({"execution_id": 41}),
            "completed",
            "trigger-1",
            "project-1",
            "issue-1",
        );
        message.runtime_device_id = "app-record-267161".to_owned();
        let mut projected = Projected {
            message: projected_view(&message),
            delta: false,
            terminal_activity: Some((Box::new(message), true)),
        };
        let mut tx = RecordingTransaction {
            queries: Arc::default(),
            record_writes: true,
        };
        public_reply::record(
            &mut tx,
            3,
            "app-record-267161",
            &execution,
            &identity.for_issue(),
            &mut projected,
        )
        .await
        .unwrap();
        let message = projected.terminal_activity.as_ref().unwrap().0.as_ref();
        assert_eq!(
            public_reply::is_public_completion(
                3,
                "app-record-267161",
                &execution,
                &identity,
                message,
            ),
            pointer.is_empty() || pointer == "/data",
            "{pointer}",
        );
        // Missing current Issue access prevents publication even for the exact turn.
        assert_eq!(
            tx.queries().len(),
            usize::from(pointer.is_empty()),
            "{pointer}"
        );
        assert!(projected.message["metadata"]["public_execution_reply"].is_null());
    }
    let mut native_message = completed_message(
        json!({"execution_id": 41, "runtime_turn_id": "native-turn"}),
        "completed",
        "trigger-1",
        "project-1",
        "issue-1",
    );
    native_message.runtime_device_id = "app-record-267161".to_owned();
    for (native_turn, request_turn, accepted) in [
        ("native-turn", "runtime-1-execution-41", true),
        ("native-turn", "runtime-1-execution-40", false),
        ("unbound-turn", "runtime-1-execution-41", false),
    ] {
        let payload = json!({
            "subtaskId": "native-turn",
            "clientUserMessageId": "trigger-1",
            "data": {"turnId": native_turn, "requestTurnId": request_turn}
        });
        let identity = RuntimeIdentity {
            event_name: "response.completed",
            runtime_task_id: "runtime-1".to_owned(),
            payload: &payload,
        };
        assert_eq!(
            public_reply::is_public_completion(
                3,
                "app-record-267161",
                &execution,
                &identity,
                &native_message,
            ),
            accepted,
        );
    }
}

#[test]
fn a_public_execution_reply_requires_a_fresh_issue_read() {
    use wegent_project_coordination::project_chat_message::{
        shared_message_payload, shared_metadata,
    };

    let source = json!({
        "type": "text",
        "content": "general activity text",
        "traceRef": "opaque trace",
        "metadata": {"public_execution_reply": "verified reply"},
    });
    assert_eq!(
        shared_metadata(&source["metadata"], false).get("public_execution_reply"),
        Some(&json!("verified reply")),
    );
    let room_event = shared_message_payload(&source);
    assert_eq!(room_event["content"], "");
    assert!(room_event["metadata"]["public_execution_reply"].is_null());
    assert_eq!(room_event["traceRef"], "opaque trace");
    assert_eq!(room_event["traceState"], "restricted");
}
