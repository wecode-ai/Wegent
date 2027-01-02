use super::snapshots::reported_snapshots;
use super::*;
use serde_json::json;

pub async fn verify_reconnect_projection(
    mysql: &brz_mysql::MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
) -> anyhow::Result<()> {
    verify_indexed_reconciliation(mysql).await?;
    const PROJECT: &str = "reconnect-fixture-project";
    const ISSUE: &str = "reconnect-fixture-issue";
    const AGENT: &str = "reconnect-fixture-agent";
    mysql.execute(
        "INSERT INTO loop_items(id, resource_type, description, metadata, created_at, updated_at) VALUES (?, 'project', '', JSON_OBJECT(), NOW(), NOW())",
        (PROJECT,),
    ).await?;
    mysql.execute(
        "INSERT INTO loop_items(id, resource_type, cloud_project_id, title, description, metadata, status, assignee_agent_id, created_at, updated_at) VALUES (?, 'task', ?, 'Reconnect issue', '', JSON_OBJECT(), 'in_progress', ?, NOW(), NOW()), (?, 'chat_agent', ?, 'Reconnect agent', '', JSON_OBJECT(), 'active', '', NOW(), NOW())",
        (ISSUE, PROJECT, AGENT, AGENT, PROJECT),
    ).await?;
    let inserted = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id, cloud_project_id, agent_id, executor_owner_user_id, status, observed_state, runtime_device_id, runtime_task_id, execution_payload, error_message) VALUES (?, ?, ?, 7, 'running', 'running', 'fixture-device', 'fixture-conversation', '{}', '')",
        (ISSUE, PROJECT, AGENT),
    ).await?;
    let execution_id = inserted.last_insert_id as i64;
    let pending = read_reconciliation_rows(
        mysql,
        7,
        "fixture-device",
        Some(&ReconcileCursors::default()),
    )
    .await?;
    assert!(pending.is_empty());
    let reconnecting = read_reconciliation_rows(mysql, 7, "fixture-device", None).await?;
    assert_eq!(
        reconcile_execution_refs(&reconnecting)
            .iter()
            .map(|reference| (reference.id, reference.task_id.as_str()))
            .collect::<Vec<_>>(),
        [(execution_id, "fixture-conversation")]
    );

    mysql.execute(
        "UPDATE loop_items SET metadata=JSON_OBJECT('ai_state', JSON_OBJECT('run_id', 'fixture-run', 'status', 'running', 'project_chat_message_id', 'missing-activity', 'runtime_task_id', 'fixture-conversation')) WHERE id=?",
        (ISSUE,),
    ).await?;
    let effects = mysql
        .with_transaction(async |tx| {
            let devices = ["fixture-device".to_owned()];
            let matched = runtime_projection::execution_for_runtime(
                tx,
                &devices,
                "fixture-conversation",
                Some(7),
                false,
            )
            .await?
            .expect("the Runtime lookup resolves the owned execution");
            assert_eq!(matched.id, execution_id);
            assert_eq!(matched.loop_item_id.as_deref(), Some(ISSUE));
            assert!(
                runtime_projection::execution_for_runtime(
                    tx,
                    &devices,
                    "fixture-conversation",
                    Some(8),
                    false,
                )
                .await?
                .is_none()
            );
            let execution = runtime_projection::reload_execution(tx, execution_id)
                .await?
                .unwrap();
            assert!(
                runtime_projection::linked_activity(tx, &execution)
                    .await?
                    .is_none()
            );
            let references = reconcile_execution_refs(std::slice::from_ref(&execution));
            let snapshots = reported_snapshots(json!({"success": true, "tasks": [
                {"executionId":execution_id,"taskId":"fixture-conversation","status":"completed","running":false}
            ]}), &references).unwrap();
            let snapshot = &snapshots[&execution_id];
            apply_snapshot(tx, activities, &execution, &snapshot.status, snapshot.running, snapshot.turn_status.as_deref()).await
        })
        .await?
        .expect("the snapshot wins the terminal transition");
    assert!(effects.changed);
    assert_eq!(
        effects.matched.as_ref().unwrap().status_or_empty(),
        "completed"
    );
    assert_eq!(effects.messages.len(), 1);
    assert_eq!(effects.messages[0].status, "completed");
    assert_eq!(effects.messages[0].metadata.0["run_id"], "fixture-run");
    assert!(effects.messages[0].metadata.0["runtime_completed_at"].is_string());
    let issue = crate::project_store::get(mysql, "task", ISSUE)
        .await?
        .unwrap();
    assert_eq!(issue.status, "in_review");
    assert_eq!(issue.metadata.0["ai_state"]["status"], "completed");

    let repeat = mysql
        .with_transaction(async |tx| {
            let execution = runtime_projection::reload_execution(tx, execution_id)
                .await?
                .unwrap();
            let activity = runtime_projection::linked_activity(tx, &execution)
                .await?
                .unwrap();
            assert_eq!(activity.message_id, effects.messages[0].message_id);
            assert_eq!(activity.status, "completed");
            apply_snapshot(tx, activities, &execution, "completed", false, None).await
        })
        .await?;
    assert!(
        repeat.is_none(),
        "duplicate snapshots must not produce lifecycle effects"
    );

    let turn_id = format!("fixture-conversation-execution-{execution_id}");
    mysql.execute(
        "UPDATE loop_item_executions SET execution_payload=JSON_SET(execution_payload,'$.origin_context',JSON_OBJECT('dispatch_role','member')) WHERE id=?",
        (execution_id,),
    ).await?;
    mysql.execute(
        "UPDATE project_chat_messages SET metadata=JSON_SET(metadata,'$.runtime_turn_id',?) WHERE id=?",
        (turn_id.as_str(), effects.messages[0].id),
    ).await?;
    let payload = json!({
        "subtaskId": turn_id,
        "eventSeq": 51,
        "data": {"value": "Late member result"},
    });
    let identity = runtime_projection::RuntimeIdentity {
        event_name: "response.completed",
        runtime_task_id: "fixture-conversation".into(),
        payload: &payload,
    };
    let (projection, _) =
        runtime_projection::project(mysql, activities, 7, "fixture-device", &identity).await?;
    assert_eq!(projection.unwrap().message["content"], "Late member result");
    let execution = mysql
        .with_transaction(async |tx| runtime_projection::reload_execution(tx, execution_id).await)
        .await?
        .expect("the reconciled execution still exists");
    let intent: Value =
        serde_json::from_str(execution.execution_payload.as_deref().unwrap_or_default())?;
    assert!(intent.get("assignment_result").is_none());
    let (brz_mysql::Json(late),):(brz_mysql::Json<Value>,) = mysql.fetch_one("SELECT JSON_EXTRACT(metadata,'$.result') FROM loop_items WHERE id=? AND resource_type='execution_result' AND cloud_project_id=? AND loop_item_id=?",(format!("execution-result-{execution_id}"),PROJECT,ISSUE)).await?;
    assert_eq!(late, "Late member result");

    let member = mysql.execute(
        r#"INSERT INTO loop_item_executions(loop_item_id, cloud_project_id, agent_id, executor_owner_user_id, status, observed_state, runtime_device_id, runtime_task_id, execution_payload, error_message) VALUES (?, ?, ?, 7, 'running', 'running', 'fixture-device', 'fixture-member', '{"origin_context":{"dispatch_role":"member"}}', '')"#,
        (ISSUE, PROJECT, AGENT),
    ).await?;
    let member_id = member.last_insert_id as i64;
    mysql
        .with_transaction(async |tx| {
            let row = runtime_projection::reload_execution(tx, member_id)
                .await?
                .unwrap();
            let evidence = apply_snapshot(tx, activities, &row, "completed", false, None).await?;
            assert!(
                evidence.is_none(),
                "status cannot complete a member ahead of its report"
            );
            let row = runtime_projection::reload_execution(tx, member_id)
                .await?
                .unwrap();
            assert_eq!(row.status_or_empty(), "running");
            let completed = apply_runtime_observation(
                tx,
                activities,
                &row,
                "completed",
                false,
                None,
                Some("Member delivered"),
            )
            .await?
            .expect("the exact persisted report completes the member");
            let completed = completed.matched.unwrap();
            assert_eq!(completed.status_or_empty(), "completed");
            let payload: Value =
                serde_json::from_str(completed.execution_payload.as_deref().unwrap()).unwrap();
            assert!(payload.get("assignment_result").is_none());
            let (brz_mysql::Json(reported),):(brz_mysql::Json<Value>,)=tx.fetch_one("SELECT JSON_EXTRACT(metadata,'$.result') FROM loop_items WHERE id=? AND resource_type='execution_result'",(format!("execution-result-{member_id}"),)).await?;
            assert_eq!(reported, "Member delivered");
            Ok(())
        })
        .await?;
    let manual_id = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,sync_state,runtime_device_id,runtime_task_id,max_retries,execution_payload,error_message)
         VALUES (?,?,?,7,'cancel_requested','running','pending','fixture-device','manual-stop',1,'{}','')",
        (ISSUE, PROJECT, AGENT),
    ).await?.last_insert_id as i64;
    mysql.with_transaction(async |tx| {
        let row = runtime_projection::reload_execution(tx, manual_id).await?.unwrap();
        let response = apply_snapshot(tx, activities, &row, "failed", false, None).await?.unwrap();
        assert!(response.matched.unwrap().is_terminal());
        let retries: i64 = tx.fetch_one(
            "SELECT count(*) FROM loop_item_executions WHERE loop_item_id=? AND id>? AND status='queued'",
            (ISSUE, manual_id),
        ).await?;
        assert_eq!(retries, 0, "A manual stop cannot restart on a failed heartbeat");
        Ok(())
    }).await?;
    verify_manager_acceptance(mysql, ISSUE, PROJECT, AGENT).await?;
    verify_accept_before_completion(mysql, activities, ISSUE, PROJECT, AGENT).await?;
    verify_revocation_confirmation(mysql, activities, ISSUE, PROJECT, AGENT).await?;
    verify_revoked_manager(mysql, activities, ISSUE, PROJECT, AGENT).await?;
    verify_late_turns(mysql, activities, ISSUE, PROJECT, AGENT).await
}

async fn verify_manager_acceptance(
    mysql: &MysqlService,
    issue: &str,
    project: &str,
    agent: &str,
) -> anyhow::Result<()> {
    use wegent_project_coordination::project_execution::dispatch;
    let group = json!({"id":"group","leader":{"kind":"agent","id":agent},"instructions":"说明".repeat(12000)});
    let mut intent = json!({"schema_version":2,"dispatch_request":{"kind":"collaboration_group"},
        "runtime_selection":{"executor_kind":"collaboration_group_dispatch"},
        "origin_context":{"dispatch_protocol_version":2,"dispatch_role":"manager",
            "manager_agent_id":agent,"collaboration_group":dispatch::group_reference(&group)}});
    let request = json!({"origin":intent["origin_context"],"message":group["instructions"]});
    dispatch::store_profile(&mut intent, &request);
    let id=mysql.execute("INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_payload,error_message) VALUES(?,?,?,7,'claimed','accepted','manager-device','large-dispatch',?,'')",
        (issue,project,agent,dispatch::encode(&intent)?)).await?.last_insert_id as i64;
    mysql
        .with_transaction(async |tx| {
            runtime_projection::open_accepted_activity(tx, id, false)
                .await?
                .expect("manager activity");
            Ok(())
        })
        .await?;
    let (status,task,brz_mysql::Json(run)):(String,String,brz_mysql::Json<Value>)=mysql.fetch_one("SELECT status,runtime_task_id,JSON_EXTRACT(metadata,'$.run_status') FROM project_chat_messages WHERE runtime_device_id='manager-device' AND metadata->>'$.execution_id'=?",(id.to_string(),)).await?;
    assert_eq!(
        (status.as_str(), task.as_str(), run.as_str().unwrap()),
        ("streaming", "large-dispatch-manager-initial", "running")
    );
    assert!(
        read_reconciliation_rows(mysql, 7, "manager-device", None)
            .await?
            .is_empty()
    );
    Ok(())
}

async fn verify_late_turns(
    mysql: &MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    issue: &str,
    project: &str,
    agent: &str,
) -> anyhow::Result<()> {
    let id = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_payload,error_message)
        VALUES (?,?,?,7,'claimed','accepted','fixture-device','revoked-live',?,'')", (issue,project,agent,json!({"origin_context":{"dispatch_role":"member","dispatch_protocol_version":2}}).to_string()),
    ).await?.last_insert_id as i64;
    let previous: i64 = mysql.fetch_one("SELECT id FROM loop_item_executions WHERE runtime_task_id='revoked-live' AND id<? ORDER BY id DESC LIMIT 1",(id,)).await?;
    let old_turn = format!("revoked-live-execution-{previous}");
    for payload in [
        json!({"eventSeq":12,"subtaskId":old_turn,"data":{"value":"Stale output"}}),
        json!({"eventSeq":13,"subtaskId":"native-turn","data":{"turnId":"native-turn","requestTurnId":old_turn,"value":"Stale output"}}),
    ] {
        let event = runtime_projection::RuntimeIdentity {
            event_name: "response.completed",
            runtime_task_id: "revoked-live".into(),
            payload: &payload,
        };
        let (projected, effects) =
            runtime_projection::project(mysql, activities, 7, "fixture-device", &event).await?;
        assert!(
            projected.is_none() && effects.matched.is_none(),
            "an earlier turn cannot complete the next claim"
        );
    }
    let row = mysql
        .with_transaction(async |tx| runtime_projection::reload_execution(tx, id).await)
        .await?
        .unwrap();
    assert_eq!(row.status_or_empty(), "claimed");
    assert_eq!(row.last_event_seq, Some(0));
    let report = "核对交付".repeat(7000);
    let valid = json!({"eventSeq":14,"subtaskId":"new-native-turn","data":{"turnId":"new-native-turn","requestTurnId":format!("revoked-live-execution-{id}"),"value":report}});
    let event = runtime_projection::RuntimeIdentity {
        event_name: "response.completed",
        runtime_task_id: "revoked-live".into(),
        payload: &valid,
    };
    let (_, effects) =
        runtime_projection::project(mysql, activities, 7, "fixture-device", &event).await?;
    assert_eq!(effects.matched.unwrap().status_or_empty(), "completed");
    let (brz_mysql::Json(full),):(brz_mysql::Json<Value>,)=mysql.fetch_one(
        "SELECT JSON_EXTRACT(metadata,'$.result') FROM loop_items WHERE resource_type='execution_result' AND id=?",
        (format!("execution-result-{id}"),)).await?;
    assert_eq!(full, report);
    // A revoked turn keeps its original empty activity. A new automatic
    // assignment has its own runtime task, while a reply uses a trigger.
    assert_revoked_result(mysql, issue, previous).await?;
    verify_member_card(mysql, activities, project, issue, agent, &report).await
}

async fn verify_member_card(
    mysql: &MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    project: &str,
    issue: &str,
    agent: &str,
    report: &str,
) -> anyhow::Result<()> {
    let task = "member-long-output";
    let intent = json!({"origin_context":{"dispatch_role":"member","dispatch_protocol_version":2}});
    let id = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_payload,error_message)
         VALUES (?,?,?,7,'claimed','accepted','fixture-device',?,?,'')", (issue,project,agent,task,intent.to_string()),
    ).await?.last_insert_id as i64;
    mysql
        .with_transaction(async |tx| {
            runtime_projection::open_accepted_activity(tx, id, false)
                .await?
                .expect("member ACK");
            Ok(())
        })
        .await?;
    let turn = format!("{task}-execution-{id}");
    for (seq, name, data) in [
        (
            1,
            "response.block.created",
            json!({"block":{"id":"call-1","type":"tool","tool_name":"shell","tool_input":{"command":"private tool input"}}}),
        ),
        (
            2,
            "response.block.created",
            json!({"block":{"id":"call-2","type":"tool","tool_name":"read_file"}}),
        ),
        (3, "response.output_text.delta", json!({"delta":report})),
        (4, "response.output_text.done", json!({"text":report})),
        (5, "response.completed", json!({"value":report})),
    ] {
        let payload = json!({"eventSeq":seq,"subtaskId":turn,"data":data});
        let event = runtime_projection::RuntimeIdentity {
            event_name: name,
            runtime_task_id: task.into(),
            payload: &payload,
        };
        let (projected, effects) =
            runtime_projection::project(mysql, activities, 7, "fixture-device", &event).await?;
        if seq == 1 {
            assert!(projected.is_none(), "must not relay the private tool event");
            let [message] = effects.messages.as_slice() else {
                panic!("expected exactly one running activity");
            };
            assert_eq!(message.metadata.0["run_status"], "running");
            assert!(
                !runtime_projection::projected_view(message)
                    .to_string()
                    .contains("private tool input")
            );
        } else if seq <= 3 {
            assert!(projected.is_none());
            assert!(effects.messages.is_empty());
        }
        let (card, status, brz_mysql::Json(metadata)): (String, String, brz_mysql::Json<Value>) = mysql.fetch_one(
            "SELECT content, status, metadata FROM project_chat_messages WHERE runtime_device_id='fixture-device' AND runtime_task_id=? AND metadata->>'$.execution_id'=?",
            (task,id.to_string())).await?;
        if seq <= 3 {
            let (encoded,): (String,) = mysql
                .fetch_one(
                    "SELECT execution_payload FROM loop_item_executions WHERE id=?",
                    (id,),
                )
                .await?;
            assert_eq!(
                serde_json::from_str::<Value>(&encoded)?["origin_context"]["runtime_output_execution_id"],
                id
            );
            assert!(!encoded.contains("private tool input"));
            assert_eq!(status, "streaming", "{name}");
            assert_eq!(metadata["run_status"], "running", "{name}");
            assert!(card.is_empty());
        } else {
            assert_eq!(card, format!("{}…", "核对交付".repeat(125)), "{name}");
        }
    }
    let (brz_mysql::Json(full),):(brz_mysql::Json<Value>,)=mysql.fetch_one(
        "SELECT JSON_EXTRACT(metadata,'$.result') FROM loop_items WHERE resource_type='execution_result' AND id=?",
        (format!("execution-result-{id}"),)).await?;
    assert_eq!(full, report);
    Ok(())
}

async fn verify_revoked_manager(
    mysql: &MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    issue: &str,
    project: &str,
    agent: &str,
) -> anyhow::Result<()> {
    let id = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_payload,error_message,execution_note)
        VALUES (?,?,?,7,'cancel_requested','running','fixture-device','group-fixture',JSON_OBJECT('executor_kind','collaboration_group_dispatch'),'','Collaboration authorization revoked: issue_or_resource_unavailable')", (issue,project,agent),
    ).await?.last_insert_id as i64;
    let manager = "group-fixture-manager-initial";
    mysql.execute(
        "INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,sender_id,sender_name,message_type,content,metadata,agent_id,runtime_device_id,runtime_task_id,runtime_activity_key,status)
         VALUES ('manager-pending',?,?,'agent',?,'Agent','text','',JSON_OBJECT('execution_id',?),?,'fixture-device',?,'manager-pending','streaming')",
        (project,issue,agent,id,agent,manager),
    ).await?;
    let payload = json!({"eventSeq":2,"data":{"value":"Withheld plan"}});
    let event = runtime_projection::RuntimeIdentity {
        event_name: "response.completed",
        runtime_task_id: manager.into(),
        payload: &payload,
    };
    let (projected, effects) =
        runtime_projection::project(mysql, activities, 7, "fixture-device", &event).await?;
    assert!(
        projected.is_none() && effects.matched.is_none(),
        "a revoked manager plan cannot be published or settle its parent"
    );
    let (status, content): (String, String) = mysql
        .fetch_one(
            "SELECT status,content FROM project_chat_messages WHERE message_id='manager-pending'",
            (),
        )
        .await?;
    assert_eq!(status, "streaming");
    assert!(content.is_empty());
    Ok(())
}

async fn verify_revocation_confirmation(
    mysql: &MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    issue: &str,
    project: &str,
    agent: &str,
) -> anyhow::Result<()> {
    for task in ["revoked-live", "revoked-snapshot"] {
        mysql
            .execute(
                "UPDATE loop_items SET status='in_progress',metadata=JSON_OBJECT() WHERE id=?",
                (issue,),
            )
            .await?;
        let id = mysql.execute(
            "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_payload,error_message,version)
             VALUES (?,?,?,7,'running','running','fixture-device',?,JSON_OBJECT('origin_context',JSON_OBJECT('dispatch_role','member')),'',4)",
            (issue, project, agent, task),
        ).await?.last_insert_id as i64;
        mysql.with_transaction(async |tx| {
            runtime_projection::open_accepted_activity(tx, id, false).await?;
            tx.execute("UPDATE loop_item_executions SET status='cancel_requested',sync_state='pending',execution_note='Collaboration authorization revoked: agent_not_available',version=version+1 WHERE id=?", (id,)).await?;
            Ok(())
        }).await?;
        let turn = format!("{task}-execution-{id}");
        let partial = json!({"eventSeq":2,"subtaskId":turn,"data":{"delta":"Withheld output"}});
        let delta = runtime_projection::RuntimeIdentity {
            event_name: "response.output_text.delta",
            runtime_task_id: task.into(),
            payload: &partial,
        };
        let (projection, pending) =
            runtime_projection::project(mysql, activities, 7, "fixture-device", &delta).await?;
        assert!(projection.is_none() && pending.messages.is_empty());
        mysql
            .with_transaction(async |tx| {
                let row = runtime_projection::reload_execution(tx, id).await?.unwrap();
                assert!(
                    apply_snapshot(tx, activities, &row, "running", true, None)
                        .await?
                        .is_none()
                );
                let pending = runtime_projection::reload_execution(tx, id).await?.unwrap();
                assert_eq!(pending.status_or_empty(), "cancel_requested");
                assert_eq!(pending.version, row.version);
                Ok(())
            })
            .await?;
        let payload =
            json!({"eventSeq": 3,"subtaskId":turn,"data":{"value":"Withheld completion"}});
        let event = runtime_projection::RuntimeIdentity {
            event_name: "response.completed",
            runtime_task_id: task.into(),
            payload: &payload,
        };
        let effects = if task == "revoked-live" {
            let (projection, effects) =
                runtime_projection::project(mysql, activities, 7, "fixture-device", &event).await?;
            assert!(projection.is_none(), "late success cannot publish a reply");
            effects
        } else {
            mysql
                .with_transaction(async |tx| {
                    let row = runtime_projection::reload_execution(tx, id).await?.unwrap();
                    apply_runtime_observation(
                        tx,
                        activities,
                        &row,
                        "completed",
                        false,
                        None,
                        Some("Withheld completion"),
                    )
                    .await
                })
                .await?
                .expect("trusted stop confirmation")
        };
        assert!(
            effects.detail.is_empty(),
            "late output cannot reach notifications"
        );
        assert_eq!(effects.matched.unwrap().status_or_empty(), "cancelled");
        let (projection, replay) =
            runtime_projection::project(mysql, activities, 7, "fixture-device", &event).await?;
        assert!(projection.is_none() && replay.matched.is_none());
        assert_revoked_result(mysql, issue, id).await?;
    }
    Ok(())
}

async fn assert_revoked_result(mysql: &MysqlService, issue: &str, id: i64) -> anyhow::Result<()> {
    let (row, activity) = mysql
        .with_transaction(async |tx| {
            let row = runtime_projection::reload_execution(tx, id).await?.unwrap();
            let activity = runtime_projection::linked_activity(tx, &row)
                .await?
                .unwrap();
            Ok((row, activity))
        })
        .await?;
    assert_eq!(row.status_or_empty(), "cancelled");
    assert_eq!(row.observed_state.as_deref(), Some("succeeded"));
    assert_eq!(
        row.termination_reason.as_deref(),
        Some("authorization_revoked")
    );
    let intent: Value = serde_json::from_str(row.execution_payload.as_deref().unwrap())?;
    assert!(intent["assignment_result"].is_null());
    let (stored,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type='execution_result' AND id=?",
            (format!("execution-result-{}", row.id),),
        )
        .await?;
    assert_eq!(stored, 0);
    assert_eq!(activity.status, "cancelled");
    assert!(!activity.content.contains("Withheld"));
    assert!(activity.metadata.0["public_execution_reply"].is_null());
    let item = crate::project_store::get(mysql, "task", issue)
        .await?
        .unwrap();
    assert_eq!(item.status, "in_progress");
    assert_ne!(item.metadata.0["ai_state"]["status"], "completed");
    Ok(())
}

async fn verify_accept_before_completion(
    mysql: &MysqlService,
    activities: &impl ProjectionActivities<brz_mysql::MysqlTransactionService>,
    issue: &str,
    project: &str,
    agent: &str,
) -> anyhow::Result<()> {
    let id = mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,executor_owner_user_id,status,observed_state,runtime_device_id,runtime_task_id,execution_payload,error_message,version)
         VALUES (?,?,?,7,'claimed','unconfirmed','fixture-device','fast-turn','{}','',4)",
        (issue, project, agent),
    ).await?.last_insert_id as i64;
    let schema: String = mysql.fetch_one("SELECT DATABASE()", ()).await?;
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
    let ack = MysqlService::connect_lazy(&format!(
        "mysql://root@{address}/{schema}?ssl-mode=disabled"
    ))?;
    let payload = json!({"eventSeq": 3, "subtaskId":format!("fast-turn-execution-{id}"), "data":{"value":"Done"}});
    let identity = runtime_projection::RuntimeIdentity {
        event_name: "response.completed",
        runtime_task_id: "fast-turn".into(),
        payload: &payload,
    };
    let completed = mysql.with_transaction_options(identity.transaction_options(), async |tx| {
        let before = runtime_projection::execution_for_runtime(
            tx, &["fixture-device".into()], "fast-turn", Some(7), false,
        ).await?.unwrap();
        assert_eq!(before.id, id);
        ack.with_transaction(async |writer| {
            writer.execute("UPDATE loop_item_executions SET observed_state='accepted', sync_state='in_sync', start_requested_at=NOW(), version=version+1 WHERE id=?", (id,)).await?;
            let before_ack = Utc::now().timestamp_micros();
            let accepted = runtime_projection::open_accepted_activity(writer, id, false).await?
                .expect("acceptance must publish the pending execution");
            let at = accepted["metadata"]["activity_at"].as_str().expect("precise activity time");
            assert!(chrono::DateTime::parse_from_rfc3339(at).unwrap().timestamp_micros() >= before_ack);
            let replay = runtime_projection::open_accepted_activity(writer, id, false).await?.unwrap();
            assert_eq!(replay["metadata"]["activity_at"], at);
            Ok(())
        }).await?;
        runtime_projection::handle_runtime_event(tx, activities, &before, &identity, &mut Vec::new()).await
    }).await?.expect("a concurrent acceptance must not swallow the ordered terminal event");
    ack.close().await;
    assert_eq!(completed.status_or_empty(), "completed");
    assert_eq!(completed.version, Some(6));
    assert_eq!(completed.last_event_seq, Some(3));
    let rows: Vec<(String,)> = mysql
        .fetch_all(
            "SELECT status FROM project_chat_messages WHERE runtime_task_id='fast-turn'",
            (),
        )
        .await?;
    assert_eq!(rows, [("completed".to_owned(),)]);
    Ok(())
}

async fn verify_indexed_reconciliation(mysql: &MysqlService) -> anyhow::Result<()> {
    mysql.execute(
        r#"INSERT INTO loop_item_executions(executor_owner_user_id,runtime_device_id,runtime_task_id,status,observed_state,sync_state,execution_payload,error_message)
        WITH RECURSIVE scope(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM scope WHERE n<120)
        SELECT 7,'bounded-device',CONCAT('envelope-',n),'claimed','accepted','pending',
          '{"runtime_selection":{"executor_kind":"collaboration_group_dispatch"}}','' FROM scope"#,
        (),
    ).await?;
    mysql.execute(
        r#"INSERT INTO loop_item_executions(executor_owner_user_id,runtime_device_id,runtime_task_id,status,observed_state,sync_state,execution_payload,error_message) VALUES
          (7,'bounded-device','legacy-envelope','claimed','accepted','pending','{"executor_kind":"collaboration_group_dispatch","runtime_selection":false}',''),
          (7,'bounded-device','broken-envelope','claimed','accepted','stale','{"origin_context":',''),
          (7,'bounded-device','native-with-invalid-legacy-payload','running','running','synced','invalid legacy payload',''),
          (7,'bounded-device','native-with-inner-selection','running','running','stale','{"executor_kind":"collaboration_group_dispatch","runtime_selection":{}}',''),
          (7,'other-device','foreign-device','running','running','stale','{}',''),
          (8,'bounded-device','foreign-owner','running','running','stale','{}',''),
          (7,'bounded-device','terminal','completed','running','stale','{}',''),
          (7,'bounded-device','','running','running','stale','{}','')"#,
        (),
    ).await?;
    mysql.execute(
        "INSERT INTO loop_item_executions(executor_owner_user_id,runtime_device_id,runtime_task_id,status,observed_state,sync_state,execution_payload,error_message)
         WITH RECURSIVE scope(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM scope WHERE n<120)
         SELECT 7,'bounded-device',CONCAT('native-',n),'running','running',
           IF(MOD(n,2)=0,'synced','stale'),'{}','' FROM scope ORDER BY n",
        (),
    ).await?;

    mysql.execute(
        "INSERT INTO loop_item_executions(executor_owner_user_id,runtime_device_id,runtime_task_id,status,observed_state,sync_state,execution_payload,error_message) VALUES
          (7,'cancel-device','cancel-pending','cancel_requested','accepted','pending','{}',''),
          (7,'cancel-device','cancel-running','cancel_requested','running','in_sync','{}',''),
          (7,'cancel-device','unrelated','running','running','in_sync','{}','')",
        (),
    ).await?;
    let cursors = ReconcileCursors::default();
    let cancellations = read_reconciliation_rows(mysql, 7, "cancel-device", Some(&cursors)).await?;
    assert_eq!(
        cancellations
            .iter()
            .map(|row| row.runtime_task_id.as_deref())
            .collect::<Vec<_>>(),
        [Some("cancel-pending"), Some("cancel-running")],
    );
    mysql.execute(
        "INSERT INTO loop_item_executions(executor_owner_user_id,runtime_device_id,runtime_task_id,status,observed_state,sync_state,execution_payload,error_message)
         WITH RECURSIVE scope(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM scope WHERE n<101)
         SELECT 7,'busy-device',CONCAT('stopping-',n),'cancel_requested','running','pending','{}','' FROM scope ORDER BY n",
        (),
    ).await?;
    let page = || read_reconciliation_rows(mysql, 7, "busy-device", Some(&cursors));
    let first = page().await?;
    assert_eq!(first.len(), RECONCILE_LIMIT);
    assert_eq!(cursors.after(8, "busy-device"), 0);
    let second = page().await?;
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].runtime_task_id.as_deref(), Some("stopping-101"));
    assert_eq!(page().await?[0].id, first[0].id);

    let registration = read_reconciliation_rows(mysql, 7, "bounded-device", None).await?;
    let heartbeat = read_reconciliation_rows(mysql, 7, "bounded-device", Some(&cursors)).await?;
    assert_eq!(registration.len(), RECONCILE_LIMIT);
    assert_eq!(
        registration[0].runtime_task_id.as_deref(),
        Some("native-with-invalid-legacy-payload")
    );
    assert_eq!(
        registration[1].runtime_task_id.as_deref(),
        Some("native-with-inner-selection")
    );
    assert_eq!(
        registration.last().unwrap().runtime_task_id.as_deref(),
        Some("native-98")
    );
    assert_eq!(heartbeat.len(), 61);
    assert_eq!(
        heartbeat[0].runtime_task_id.as_deref(),
        Some("native-with-inner-selection")
    );
    assert_eq!(
        heartbeat.last().unwrap().runtime_task_id.as_deref(),
        Some("native-119")
    );
    Ok(())
}
