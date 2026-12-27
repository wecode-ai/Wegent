// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn only_a_newer_comment_can_take_over_an_active_decision() {
    let mut root = json!({"progress_decision":{"digest":"previous"}});
    let old = DecisionReply {
        execution: 3,
        comment: 10,
    };
    let current = DecisionReply {
        execution: 4,
        comment: 12,
    };
    assert!(old.claim(&mut root, 10, "active").is_err());
    assert!(current.claim(&mut root, 9, "completed").is_err());
    current.claim(&mut root, 9, "active").unwrap();
    assert!(root["progress_decision"].is_null());
    assert!(old.claim(&mut root, 9, "active").is_err());
    root["final_decision"] = json!({"digest":"receipt"});
    let recorded = root.clone();
    current.claim(&mut root, 9, "completed").unwrap();
    assert_eq!(root, recorded);
}

fn closed_manager() -> Manager {
    Manager {
        agent: "agent".into(),
        name: "manager".into(),
        dispatch: "dispatch".into(),
        group: json!({}),
        execution: 1,
        device: None,
        intent: json!({}),
        turn: "8".into(),
        first: "2".into(),
        has_device_turn: false,
        live: false,
    }
}

#[test]
fn oversized_automatic_decisions_do_not_shorten_human_or_directed_comments() {
    let mut manager = closed_manager();
    let mut text = "界".repeat(crate::project_activity_comments::COMMENT_BYTES / 3);
    assert_eq!(manager.decision_comment(&text).unwrap().text, text);
    text.push('!');
    assert_eq!(
        manager.decision_comment(&text).unwrap().text,
        format!("{}…", "界".repeat(500))
    );
    manager.intent = json!({"origin_context":{"comment_trigger_message_id":"user"}});
    assert!(manager.decision_comment(&text).is_err());
    manager.intent = json!({});
    manager.execution = 0;
    assert!(manager.decision_comment(&text).is_err());
}

#[test]
fn closed_turn_can_only_replay_its_original_receipt() {
    let manager = closed_manager();
    let value = json!({"manager_runtime_task_id":"8","digest":"original"});
    assert!(manager.receipt(&value, "original", "digest").is_ok());
    assert!(manager.receipt(&value, "other", "digest").is_err());
    assert!(
        manager
            .receipt(
                &json!({"manager_runtime_task_id":"7","digest":"original"}),
                "original",
                "digest"
            )
            .is_err()
    );
}

#[tokio::test]
async fn only_the_completed_round_turn_can_resume_and_close_its_planning_card() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Sql};
    let db = MysqlRows::start_results_with_text_updates(|sql| {
        if sql.contains("SELECT id, agent_id, metadata") {
            let row = vec![
                ("id", Sql::I64(11)),
                ("agent_id", Sql::Text("agent".into())),
                (
                    "metadata",
                    Sql::Text(
                        json!({
                            "activity_type": "manager_assignment",
                            "dispatch_id": "d",
                            "coordination_round_id": "r1",
                            "manager_runtime_task_id": "turn",
                            "manager_answer_execution_id": 4,
                            "dispatch_assignments": [{"status":"completed"}]
                        })
                        .to_string(),
                    ),
                ),
            ];
            return (row.clone(), vec![row]);
        }
        if sql.contains("SELECT status,metadata") {
            let row = vec![
                ("status", Sql::Text("pending".into())),
                (
                    "metadata",
                    Sql::Text(
                        json!({
                            "activity_type": "manager_execution",
                            "dispatch_id": "d",
                            "coordination_round_id": "r1"
                        })
                        .to_string(),
                    ),
                ),
            ];
            return (row.clone(), vec![row]);
        }
        (vec![], vec![])
    })
    .await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let resume = hash("manager-resume:d:r1");
    let (planning, ()) = run(
        &state.mysql,
        async |tx| {
            let mut manager = Manager {
                agent: "agent".into(),
                name: "manager".into(),
                dispatch: "d".into(),
                group: json!({}),
                execution: 1,
                device: None,
                intent: json!({}),
                turn: "turn".into(),
                first: hash("[\"d\",\"r0\"]"),
                has_device_turn: true,
                live: true,
            };
            let root = json!({"last_batch":"batch","last_manager_run":"turn","last_manager_turn":"initial"});
            assert!(manager.open(tx, &state.mysql,"7","issue",&root,"active").await.is_err());
            manager.first = hash("[\"d\",\"r1\"]");
            manager.has_device_turn = false;
            assert!(manager.open(tx, &state.mysql,"7","issue",&root,"active").await.is_err());
            let other_session = json!({"last_batch":"batch","last_manager_run":"other"});
            assert!(manager.open(tx, &state.mysql,"7","issue",&other_session,"active").await.is_err());
            manager.has_device_turn = true;
            let batch = manager.open(tx, &state.mysql,"7","issue",&root,"active").await?.unwrap();
            let planning = finish_planning(tx, "7", "issue", batch).await?;
            Ok(Completion::Commit((planning, ())))
        },
        Error::internal,
    )
    .await
    .unwrap();
    assert_eq!(planning.as_deref(), Some(resume.as_str()));
    let update = db
        .queries()
        .into_iter()
        .find(|sql| sql.starts_with("UPDATE project_chat_messages SET status='completed'"))
        .expect("planning card update");
    assert!(update.contains("metadata=?"));
    let completed =
        complete_planning_metadata(json!({"activity_type":"manager_execution"}), "d", "r1");
    assert_eq!(completed["run_status"], "succeeded");
    assert_eq!(completed["runtime_turn_id"], hash("[\"d\",\"r1\"]"));
    assert!(
        completed["activity_at"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
}
