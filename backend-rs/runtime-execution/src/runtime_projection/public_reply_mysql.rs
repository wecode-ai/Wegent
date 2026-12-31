// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Real project reply projection against the isolated collaboration schema.

use brz_mysql::{Json, MysqlService};
use serde_json::{Value, json};

use super::{Projected, RuntimeIdentity, activity, projected_view, public_reply};

const DEVICE: &str = "public-reply-fixture-device";
const TASK: &str = "public-reply-fixture-task";
const MESSAGE: &str = "public-reply-fixture-message";
const TRIGGER: &str = "public-reply-fixture-comment";

pub async fn verify_public_reply(mysql: &MysqlService) -> anyhow::Result<()> {
    let scope = format!("comment:{TRIGGER}");
    let intent = json!({"origin_context":{"comment_trigger_message_id":TRIGGER}}).to_string();
    let inserted = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,executor_owner_user_id,assigner_user_id,
         agent_id,status,runtime_device_id,runtime_task_id,execution_scope,execution_payload,error_message,
         version,last_event_seq,attempt_no) VALUES ('root','1001',7,8,'fixture-agent','completed',?,?,?,?,'',4,2,1)",
        (DEVICE, TASK, scope, intent),
    ).await?;
    let execution_id = inserted.last_insert_id as i64;
    let turn = format!("{TASK}-execution-{execution_id}");
    let metadata = json!({"execution_id":execution_id,"runtime_turn_id":turn,
        "runtime_completed_at":"2026-11-10T00:00:00Z"});
    let inserted = mysql
        .execute(
            "INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,sender_id,
         sender_name,agent_id,message_type,content,metadata,trigger_message_id,runtime_device_id,
         runtime_task_id,status) VALUES (?,'1001','root','agent','fixture-agent','Fixture agent',
         'fixture-agent','text','Snapshot text',?,?,?,?,'completed')",
            (MESSAGE, Json(metadata.clone()), TRIGGER, DEVICE, TASK),
        )
        .await?;
    let message_id = inserted.last_insert_id as i64;
    verify_live_delta(mysql, message_id, &metadata).await?;

    for (scenario, user, bound_turn, turn_id, native_request, is_public) in [
        ("ordinary", 7, turn.as_str(), turn.as_str(), None, true),
        (
            "process-after-snapshot",
            7,
            turn.as_str(),
            turn.as_str(),
            None,
            false,
        ),
        (
            "snapshot-first",
            7,
            turn.as_str(),
            turn.as_str(),
            None,
            true,
        ),
        (
            "native-snapshot-first",
            7,
            "native-turn",
            "native-turn",
            Some(turn.as_str()),
            true,
        ),
        (
            "native-wrong-request",
            7,
            "native-turn",
            "native-turn",
            Some("other-execution"),
            false,
        ),
        (
            "native-wrong-turn",
            7,
            "native-turn",
            "another-turn",
            Some(turn.as_str()),
            false,
        ),
        ("wrong-turn", 7, turn.as_str(), "another-turn", None, false),
        ("wrong-owner", 8, turn.as_str(), turn.as_str(), None, false),
        (
            "revoked-assigner",
            7,
            turn.as_str(),
            turn.as_str(),
            None,
            false,
        ),
    ] {
        let mut metadata = metadata.clone();
        metadata["runtime_turn_id"] = json!(bound_turn);
        mysql
            .execute(
                "UPDATE loop_item_executions SET last_event_seq=2 WHERE id=?",
                (execution_id,),
            )
            .await?;
        mysql
            .execute(
                "UPDATE project_chat_messages SET metadata=?,content='Snapshot text' WHERE id=?",
                (Json(metadata), message_id),
            )
            .await?;
        if scenario == "revoked-assigner" {
            mysql.execute("DELETE FROM resource_members WHERE resource_type='CloudProject' AND resource_id=1001 AND entity_type='user' AND entity_id='8'", ()).await?;
        }
        let mut payload = json!({"eventSeq":3,"subtaskId":turn_id,"clientUserMessageId":TRIGGER,
            "data":{"value":"Certified reply"}});
        if scenario == "process-after-snapshot" {
            payload["data"] = json!({"value":"Private progress", "valueOrigin":"process_fallback"});
        }
        if let Some(request_id) = native_request {
            payload["data"]["requestTurnId"] = json!(request_id);
            payload["data"]["turnId"] = json!(turn_id);
        }
        let identity = RuntimeIdentity {
            event_name: "response.completed",
            runtime_task_id: TASK.into(),
            payload: &payload,
        };
        let identity = identity.for_issue();
        let projected = mysql
            .with_transaction(async |tx| {
                let execution = activity::reload_execution(tx, execution_id).await?.unwrap();
                if scenario == "ordinary" {
                    let message = activity::reload_activity(tx, message_id).await?.unwrap();
                    let mut projected = Projected {
                        message: projected_view(&message),
                        delta: false,
                        terminal_activity: Some((Box::new(message), true)),
                    };
                    public_reply::record(tx, user, DEVICE, &execution, &identity, &mut projected)
                        .await?;
                    return Ok(Some(projected));
                }
                activity::restore_reconciled_completion(tx, user, DEVICE, &execution, &identity)
                    .await
            })
            .await?;
        let (stored, content, status): (Json<Value>, String, String) = mysql
            .fetch_one(
                "SELECT metadata,content,status FROM project_chat_messages WHERE id=?",
                (message_id,),
            )
            .await?;
        if scenario == "process-after-snapshot" {
            assert_eq!(status, "completed");
            assert!(content.is_empty());
            assert_eq!(projected.as_ref().unwrap().message["content"], "");
        }
        let expected = is_public.then_some("Certified reply");
        assert_eq!(
            stored.0["public_execution_reply"].as_str(),
            expected,
            "{scenario}"
        );
        assert_eq!(
            projected
                .as_ref()
                .and_then(|value| value.message["metadata"]["public_execution_reply"].as_str()),
            expected,
            "{scenario}",
        );
        if matches!(scenario, "snapshot-first" | "native-snapshot-first") {
            assert!(!projected.unwrap().terminal_activity.unwrap().1);
        }
    }
    Ok(())
}

async fn verify_live_delta(
    mysql: &MysqlService,
    message_id: i64,
    metadata: &Value,
) -> anyhow::Result<()> {
    for (status, event) in [
        ("pending", "response.output_text.delta"),
        ("streaming", "response.output_text.delta"),
        ("pending", "response.refusal.delta"),
    ] {
        mysql
            .execute(
                "UPDATE project_chat_messages SET status=?,content='',metadata=? WHERE id=?",
                (status, Json(metadata.clone()), message_id),
            )
            .await?;
        let payload = json!({"eventSeq":3,"data":{"delta":"Live progress"}});
        let identity = RuntimeIdentity {
            event_name: event,
            runtime_task_id: TASK.into(),
            payload: &payload,
        };
        let projected = mysql
            .with_transaction(async |tx| {
                super::project_runtime_event(
                    tx,
                    &crate::TestActivities,
                    super::ChatLookup::Deferred(7, DEVICE, None),
                    &identity.for_issue(),
                    false,
                    &mut Vec::new(),
                )
                .await
            })
            .await?
            .expect("an open activity accepts live output without a start event");
        let (stored_status, stored_content, stored_metadata): (String, String, Json<Value>) = mysql
            .fetch_one(
                "SELECT status,content,metadata FROM project_chat_messages WHERE id=?",
                (message_id,),
            )
            .await?;
        assert_eq!(stored_status, "streaming", "{status}: {event}");
        assert_eq!(stored_content, "Live progress");
        assert_eq!(stored_metadata.0["run_status"], "running");
        assert_eq!(projected.message["status"], "streaming");
        assert_eq!(projected.message["content"], "Live progress");
    }
    mysql.execute(
        "UPDATE project_chat_messages SET status='completed',content='Snapshot text',metadata=? WHERE id=?",
        (Json(metadata.clone()), message_id),
    ).await?;
    Ok(())
}
