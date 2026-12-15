// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_store_edit::MessageEditOwnership;
use crate::task_store_statements::{SUBTASK_MAPPED_COLUMNS, TASK_MAPPED_COLUMNS};
use serde_json::json;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Column};

const TASK: i64 = 9007199254740993;
const OWNER: i64 = 17;
const PARENT: i64 = 31;
const USER: i64 = 32;
const ASSISTANT: i64 = 33;

#[test]
fn queue_member_keeps_the_exact_persisted_integer_ids() {
    let key = HandoffKey::from_member("9007199254740993:31").unwrap();
    assert_eq!(key.task_id(), TASK);
    assert_eq!(key.completed_subtask_id(), PARENT);
    for invalid in ["0:31", "1:-31", "1:31:32", "01:31", "1:+31", "1:"] {
        assert!(HandoffKey::from_member(invalid).is_none());
    }
}

fn stored_intent(next_pair: Value) -> Value {
    json!({
        "advance_info": {"next_stage_index": 1, "context_passing": "previous_bot"},
        "next_pair": next_pair
    })
}

fn task_row(document: &Value) -> Row {
    TASK_MAPPED_COLUMNS
        .iter()
        .map(|&name| {
            let value = match name {
                "id" => Column::I64(TASK),
                "user_id" => Column::I64(OWNER),
                "is_active" => Column::I64(1),
                "json" => Column::Text(document.to_string()),
                _ => Column::Null,
            };
            (name, value)
        })
        .collect()
}

fn user_row(task_id: i64) -> Row {
    SUBTASK_MAPPED_COLUMNS
        .iter()
        .map(|&name| {
            let value = match name {
                "id" => Column::I64(USER),
                "task_id" => Column::I64(task_id),
                "role" => Column::Text("USER".into()),
                _ => Column::Null,
            };
            (name, value)
        })
        .collect()
}

async fn database_fixture(
    document: Value,
    owned: bool,
    assistant_id: i64,
    assistant_status: &'static str,
    user_task_id: i64,
) -> MysqlRows {
    MysqlRows::start_results(move |sql| {
        if sql.starts_with("UPDATE ") {
            return (Vec::new(), Vec::new());
        }
        let (row, present) = if sql.contains("FROM tasks_0005") {
            assert!(sql.ends_with("LIMIT 1 FOR UPDATE"));
            (task_row(&document), true)
        } else if sql.contains("FROM kinds") {
            assert!(sql.contains("WHERE user_id = ? AND kind = 'PipelineRecovery'"));
            assert!(sql.contains("namespace = 'internal' AND name = ?"));
            assert!(sql.ends_with("LIMIT 1 FOR UPDATE"));
            (vec![("id", Column::I64(3))], owned)
        } else if sql.starts_with("SELECT id, status FROM subtasks_0005") {
            assert!(sql.contains("'PENDING_CONFIRMATION'"));
            assert!(sql.ends_with("ORDER BY message_id DESC, id DESC LIMIT 1 FOR UPDATE"));
            (
                vec![
                    ("id", Column::I64(assistant_id)),
                    ("status", Column::Text(assistant_status.into())),
                ],
                true,
            )
        } else if sql.contains("FROM subtasks_0005") {
            assert!(sql.ends_with("LIMIT 1 FOR UPDATE"));
            (user_row(user_task_id), true)
        } else {
            panic!("unexpected statement: {sql}");
        };
        let results = if present {
            vec![row.clone()]
        } else {
            Vec::new()
        };
        (row, results)
    })
    .await
}

fn key() -> HandoffKey {
    HandoffKey::from_member(&format!("{TASK}:{PARENT}")).unwrap()
}

fn tables() -> MessageEditTables {
    MessageEditTables {
        tasks: "tasks_0005".into(),
        subtasks: "subtasks_0005".into(),
        ownership: MessageEditOwnership::OwnershipProbe,
    }
}

async fn verify_fixture(
    document: Value,
    owned: bool,
    assistant_id: i64,
    assistant_status: &'static str,
    user_task_id: i64,
) -> (Verification, Vec<String>) {
    let database = database_fixture(
        document,
        owned,
        assistant_id,
        assistant_status,
        user_task_id,
    )
    .await;
    let key = HandoffKey::from_member(&format!("{TASK}:{PARENT}")).unwrap();
    let tables = MessageEditTables {
        tasks: "tasks_0005".into(),
        subtasks: "subtasks_0005".into(),
        ownership: MessageEditOwnership::OwnershipProbe,
    };
    let result = database
        .mysql
        .with_transaction(async |tx| verify_on(tx, &tables, key).await)
        .await
        .unwrap();
    (result, database.queries())
}

#[tokio::test]
async fn prepared_claim_and_acknowledgement_recheck_the_same_locked_pair() {
    let mut expected = LegacyIntent {
        key: key(),
        owner_user_id: OWNER,
        next_stage_index: 1,
        advance_info: stored_intent(Value::Null)["advance_info"].clone(),
        next_pair: Some(CommittedPair {
            user_subtask_id: USER,
            assistant_subtask_id: ASSISTANT,
        }),
        dispatch_acknowledged: false,
    };
    let stored = stored_intent(json!([USER, ASSISTANT]));
    let database = database_fixture(
        document(stored.clone(), 1),
        true,
        ASSISTANT,
        "PENDING",
        TASK,
    )
    .await;
    let tables = tables();
    assert!(
        database
            .mysql
            .with_transaction(async |tx| claim_prepared_on(tx, &tables, &expected).await)
            .await
            .unwrap()
    );
    let writes = |db: &MysqlRows| {
        db.queries()
            .into_iter()
            .filter(|sql| sql.starts_with("UPDATE "))
            .collect::<Vec<_>>()
    };
    let updates = writes(&database);
    assert_eq!(updates.len(), 2);
    assert!(updates[0].contains("role = 'ASSISTANT' AND status = 'PENDING'"));
    assert!(updates[1].contains("'$.status.status', 'RUNNING'"));

    for (acceptance, function) in [
        (Acceptance::Stream, "JSON_SET"),
        (Acceptance::ExecutorManager, "JSON_REMOVE"),
    ] {
        let database = database_fixture(
            document(stored.clone(), 1),
            true,
            ASSISTANT,
            "RUNNING",
            TASK,
        )
        .await;
        assert!(
            database
                .mysql
                .with_transaction(async |tx| acknowledge_prepared_on(
                    tx, &tables, &expected, acceptance
                )
                .await)
                .await
                .unwrap()
        );
        assert_eq!(writes(&database).len(), 1);
        assert!(writes(&database)[0].contains(function));
    }

    let mut acknowledged = stored.clone();
    acknowledged["dispatch_acknowledged"] = json!(true);
    let database =
        database_fixture(document(acknowledged, 1), true, ASSISTANT, "RUNNING", TASK).await;
    assert!(
        !database
            .mysql
            .with_transaction(async |tx| acknowledge_prepared_on(
                tx,
                &tables,
                &expected,
                Acceptance::ExecutorManager
            )
            .await)
            .await
            .unwrap()
    );
    expected.dispatch_acknowledged = true;
    assert!(
        database
            .mysql
            .with_transaction(async |tx| acknowledge_prepared_on(
                tx,
                &tables,
                &expected,
                Acceptance::Stream
            )
            .await)
            .await
            .unwrap()
    );
    assert!(writes(&database).is_empty());
}

fn document(intent: Value, stage: u64) -> Value {
    json!({
        "metadata": {"labels": {format!("pipelineAutoAdvance:{PARENT}"): intent.to_string()}},
        "spec": {"currentStage": stage},
        "status": {"status": "RUNNING"}
    })
}

#[tokio::test]
async fn verifies_before_and_after_the_source_commits_the_pair() {
    let pending = document(stored_intent(Value::Null), 0);
    let (result, queries) = verify_fixture(pending, true, PARENT, "COMPLETED", TASK).await;
    let Verification::Ready(intent) = result else {
        panic!("expected an unprepared handoff, received {result:?}");
    };
    assert_eq!(intent.owner_user_id, OWNER);
    assert_eq!(intent.next_stage_index, 1);
    assert!(intent.next_pair.is_none());
    assert!(!intent.dispatch_acknowledged);
    assert_eq!(queries.len(), 3);

    let mut stored = stored_intent(json!([USER, ASSISTANT]));
    stored["dispatch_acknowledged"] = json!(true);
    let paired = document(stored, 1);
    let (result, queries) = verify_fixture(paired, true, ASSISTANT, "RUNNING", TASK).await;
    let Verification::Ready(intent) = result else {
        panic!("expected a committed pair, received {result:?}");
    };
    assert_eq!(
        intent.next_pair,
        Some(CommittedPair {
            user_subtask_id: USER,
            assistant_subtask_id: ASSISTANT,
        })
    );
    assert!(intent.dispatch_acknowledged);
    assert_eq!(queries.len(), 4);
    assert!(queries.iter().all(|sql| sql.starts_with("SELECT ")));
}

#[tokio::test]
async fn refuses_foreign_inventory_or_a_newer_rust_handoff() {
    let pending = document(stored_intent(Value::Null), 0);
    let (result, queries) = verify_fixture(pending.clone(), false, PARENT, "COMPLETED", TASK).await;
    assert!(matches!(result, Verification::NoOwnedInventory));
    assert_eq!(queries.len(), 2);

    let mut native = pending;
    native["metadata"]["labels"]["pipelinePendingHandoff"] = json!("33:34:35");
    let (result, queries) = verify_fixture(native, true, PARENT, "COMPLETED", TASK).await;
    assert!(matches!(result, Verification::NativePending));
    assert_eq!(queries.len(), 1);
}

#[tokio::test]
async fn refuses_stale_latest_or_an_unrelated_user_subtask() {
    let paired = document(stored_intent(json!([USER, ASSISTANT])), 1);
    let (result, queries) = verify_fixture(
        paired.clone(),
        true,
        ASSISTANT + 1,
        "PENDING_CONFIRMATION",
        TASK,
    )
    .await;
    assert!(matches!(result, Verification::Changed));
    assert_eq!(queries.len(), 3);

    let (result, _) = verify_fixture(paired, true, ASSISTANT, "PENDING", TASK + 1).await;
    assert!(matches!(result, Verification::Invalid));
}

#[tokio::test]
async fn malformed_intent_stays_distinct_from_an_absent_label() {
    let malformed = document(json!({"advance_info": {"next_stage_index": 1}}), 0);
    let (result, queries) = verify_fixture(malformed, true, PARENT, "COMPLETED", TASK).await;
    assert!(matches!(result, Verification::Invalid));
    assert_eq!(queries.len(), 1);

    let absent = json!({"spec": {}, "status": {"status": "PENDING"}});
    let (result, _) = verify_fixture(absent, true, PARENT, "COMPLETED", TASK).await;
    assert!(matches!(result, Verification::Missing));
}
