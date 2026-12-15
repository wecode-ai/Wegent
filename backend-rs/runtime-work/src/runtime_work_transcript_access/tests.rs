// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::scope::{related_item_filter_sql, task_item_statement};
use super::*;

fn execution(runtime_task_id: Option<&str>, payload: &str) -> ExecutionRow {
    ExecutionRow {
        id: 41,
        executor_owner_user_id: 86,
        agent_id: String::new(),
        team_id: 0,
        runtime_device_id: Some("device-1".to_string()),
        runtime_task_id: runtime_task_id.map(str::to_string),
        execution_payload: payload.to_string(),
    }
}

#[test]
fn candidate_task_ids_include_the_manager_base_identity() {
    assert_eq!(
        candidate_task_ids("runtime-1"),
        vec!["runtime-1".to_string()]
    );
    assert_eq!(
        candidate_task_ids("runtime-1-manager-initial"),
        vec![
            "runtime-1-manager-initial".to_string(),
            "runtime-1".to_string()
        ]
    );
}

#[test]
fn conversation_task_id_prefers_the_recorded_runtime_task() {
    let row = execution(Some("runtime-9"), "");
    assert_eq!(row.conversation_task_id(), "runtime-9");
    assert!(row.matches_local_task("runtime-9"));
    assert!(!row.matches_local_task("runtime-8"));
}

#[test]
fn conversation_task_id_falls_back_to_the_queue_identity() {
    let row = execution(
        None,
        "{\"origin_context\": {\"comment_continue_task_id\": \"task-7\"}}",
    );
    assert_eq!(row.conversation_task_id(), "task-7");
    let row = execution(None, "");
    assert_eq!(row.conversation_task_id(), "codex-queue-41");
}

#[test]
fn group_dispatch_sessions_expose_the_manager_identity() {
    let payload = "{\"runtime_selection\": {\"executor_kind\": \"collaboration_group_dispatch\"}}";
    let row = execution(Some("runtime-9"), payload);
    assert_eq!(row.executor_type(), "collaboration_group_dispatch");
    assert_eq!(row.conversation_task_id(), "runtime-9-manager-initial");
}

#[test]
fn executor_type_matches_the_source_selection_rules() {
    assert_eq!(execution(None, "").executor_type(), "generic_robot");
    let mut row = execution(None, "");
    row.agent_id = "agent-1".to_string();
    assert_eq!(row.executor_type(), "project_robot");
    let mut row = execution(None, "");
    row.team_id = 3;
    assert_eq!(row.executor_type(), "wegent_team");
    let row = execution(
        None,
        "{\"runtime_selection\": {\"executor_kind\": \"generic_robot\"}, \"agent_id\": \"a\"}",
    );
    assert_eq!(row.executor_type(), "generic_robot");
}

#[test]
fn transcript_statements_render_the_source_text_protocol() {
    let project = 5_049_883_596_412_196_850_i64;
    let executions = session_executions_statement(
        project,
        "WEWORK116DFF-60",
        &["runtime-22312919".to_string()],
    );
    assert!(!executions.contains('?'), "{executions}");
    assert!(
        executions.contains(
            "WHERE loop_item_executions.cloud_project_id = '5049883596412196850' \
             AND loop_item_executions.loop_item_id = 'WEWORK116DFF-60' \
             AND loop_item_executions.runtime_task_id IN ('runtime-22312919')"
        ),
        "{executions}"
    );
    // The Source filters the device in Python, never in this statement.
    assert!(
        !executions.contains("loop_item_executions.runtime_device_id = "),
        "{executions}"
    );

    let task = task_item_statement("WEWORK116DFF-60", project);
    assert!(!task.contains('?'), "{task}");
    assert!(
        task.contains(
            "WHERE loop_items.id = 'WEWORK116DFF-60' \
             AND loop_items.cloud_project_id = '5049883596412196850' \
             AND loop_items.resource_type = 'task'"
        ),
        "{task}"
    );

    let base = binding_base_statement("runtime-22312919", project, "WEWORK116DFF-60");
    assert!(!base.contains('?'), "{base}");
    let owners = binding_owner_statement(&base);
    assert!(
        owners.starts_with("SELECT DISTINCT loop_items.task_user_id AS loop_items_task_user_id")
            && owners.ends_with("AND loop_items.resource_type IN ('execution')"),
        "{owners}"
    );
    let rows = binding_rows_statement(
        &base,
        &["loop_items.task_user_id = 86 AND loop_items.device_id IN ('device-1')".to_string()],
    );
    assert!(
        rows.contains(
            "AND loop_items.task_user_id = 86 \
             AND loop_items.device_id IN ('device-1') \
             AND loop_items.resource_type IN ('execution') \
             ORDER BY loop_items.linked_at DESC, loop_items.id DESC"
        ),
        "{rows}"
    );
    assert!(
        binding_rows_statement(&base, &[]).contains("AND false AND loop_items.resource_type"),
        "an empty owner set becomes `false()`"
    );

    let devices = owned_device_statement(86);
    assert!(!devices.contains('?'), "{devices}");
    assert!(
        devices.contains(
            "WHERE kinds.user_id = 86 AND kinds.kind = 'Device' \
             AND kinds.namespace = 'default' AND kinds.is_active = true"
        ),
        "{devices}"
    );
    assert!(
        devices.starts_with(
            "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name, \
             kinds.json AS kinds_json \nFROM kinds \n"
        ),
        "{devices}"
    );

    let activities =
        member_session_owners_statement(project, "WEWORK116DFF-60", "runtime-22312919");
    assert!(!activities.contains('?'), "{activities}");
    assert_eq!(
        activities,
        "SELECT project_chat_messages.id AS project_chat_messages_id, \
             project_chat_messages.sender_type AS project_chat_messages_sender_type, \
             project_chat_messages.sender_id AS project_chat_messages_sender_id, \
             project_chat_messages.agent_id AS project_chat_messages_agent_id, \
             project_chat_messages.runtime_device_id AS project_chat_messages_runtime_device_id, \
             project_chat_messages.runtime_task_id AS project_chat_messages_runtime_task_id, \
             project_chat_messages.metadata AS project_chat_messages_metadata \
             \nFROM project_chat_messages \n\
             WHERE project_chat_messages.project_id = '5049883596412196850' \
             AND project_chat_messages.task_id = 'WEWORK116DFF-60' \
             AND project_chat_messages.runtime_task_id = 'runtime-22312919' \
             AND (project_chat_messages.deleted_at IS NULL \
             OR project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))"
    );

    let managers = manager_assignment_statement(project, "WEWORK116DFF-60");
    assert_eq!(
        managers,
        "SELECT project_chat_messages.metadata AS project_chat_messages_metadata \
             \nFROM project_chat_messages \n\
             WHERE project_chat_messages.project_id = '5049883596412196850' \
             AND project_chat_messages.task_id = 'WEWORK116DFF-60' \
             ORDER BY project_chat_messages.created_at DESC"
    );
}

#[test]
fn related_item_filter_renders_the_source_subqueries() {
    let sql = related_item_filter_sql(86);
    assert!(sql.contains("loop_items.created_by_user_id = 86"));
    assert!(sql.contains("loop_items.assignee_user_id = 86"));
    assert!(sql.contains("loop_items.resource_type IN ('execution')"));
    assert!(sql.contains("loop_items.resource_type IN ('collaborator')"));
    assert!(sql.contains("loop_items.resource_type IN ('chat_agent')"));
    assert!(sql.contains("'1970-01-01 00:00:01'"));
}
use serde_json::json;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Column};
fn group_dispatch_row(id: i64, dispatch_id: &str) -> Row {
    vec![
        ("loop_item_executions_id", Column::I64(id)),
        (
            "loop_item_executions_executor_owner_user_id",
            Column::I32(86),
        ),
        ("loop_item_executions_agent_id", Column::Text(String::new())),
        ("loop_item_executions_team_id", Column::I32(0)),
        (
            "loop_item_executions_runtime_device_id",
            Column::Text("device".into()),
        ),
        ("loop_item_executions_runtime_task_id", Column::Null),
        (
            "loop_item_executions_execution_payload",
            Column::Text(
                json!({
                    "executor_kind": "collaboration_group_dispatch",
                    "origin_context": {"dispatch_id": dispatch_id}
                })
                .to_string(),
            ),
        ),
    ]
}

#[tokio::test]
async fn project_snapshot_dispatch_lookup_keeps_both_historical_authorities() {
    let mysql = MysqlRows::start_results(|sql| {
        if sql.contains("loop_item_executions.id = ?") {
            assert!(sql.contains("loop_item_executions.cloud_project_id = ?"));
            assert!(sql.contains("loop_item_executions.loop_item_id = ?"));
        } else {
            assert!(sql.contains("loop_item_executions.cloud_project_id = '9'"));
            assert!(sql.contains("loop_item_executions.loop_item_id = 'issue'"));
        }
        let row = group_dispatch_row(42, "other-dispatch");
        let results = if sql.contains("loop_item_executions.id = ?") {
            vec![row.clone()]
        } else {
            vec![group_dispatch_row(41, "historical-dispatch"), row.clone()]
        };
        (row, results)
    })
    .await;
    for (metadata, expected) in [
        (json!({"execution_id": 42}), 42),
        (json!({"dispatch_id": "historical-dispatch"}), 41),
        (
            json!({"execution_id": 42, "dispatch_id": "historical-dispatch"}),
            41,
        ),
        (
            json!({"execution_id": 42, "dispatch_id": "no-longer-matches"}),
            42,
        ),
    ] {
        let actual = collaboration_dispatch_for_activity(&mysql.mysql, 9, "issue", &metadata)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(actual.id, expected);
    }
    let requests = mysql.requests();
    assert_eq!(
        requests
            .iter()
            .filter(|query| query.sql.contains("FROM loop_item_executions"))
            .map(|query| query.args)
            .collect::<Vec<_>>(),
        [3, 0, 0, 0]
    );
}

#[tokio::test]
async fn member_assignment_checks_both_aliases_with_one_owned_read() {
    let mysql = MysqlRows::start_results(|sql| {
        assert!(sql.contains("kinds.user_id = 86"));
        assert!(sql.contains("kinds.is_active = true"));
        let device = |id| {
            vec![
                ("kinds_id", Column::I64(id)),
                ("kinds_name", Column::Text("shared".into())),
                (
                    "kinds_json",
                    Column::Text(
                        json!({"spec":{"deviceType":"app","deviceId":format!("app-{id}")}})
                            .to_string(),
                    ),
                ),
            ]
        };
        let rows = if sql.contains("AND kinds.id = 7") {
            vec![device(7)]
        } else {
            vec![device(7), device(8)]
        };
        (device(7), rows)
    })
    .await;
    for (left, right, accepted, reads) in [
        ("app-record-7", "app-record-7", true, 1),
        ("app-record-7", "app-record-8", false, 0),
        ("app-record-7", " app-7 ", true, 1),
        ("app-7", "app-8", false, 1),
        ("shared", "shared", false, 1),
    ] {
        let before = mysql.queries().len();
        assert_eq!(
            assignment_devices_match(&mysql.mysql, 86, left, right)
                .await
                .unwrap(),
            accepted,
            "{left} {right}"
        );
        assert_eq!(mysql.queries().len() - before, reads);
    }
}
