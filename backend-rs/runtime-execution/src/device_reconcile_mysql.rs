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
    let pending = read_reconciliation_rows(mysql, 7, "fixture-device", true).await?;
    assert!(pending.is_empty());
    let reconnecting = read_reconciliation_rows(mysql, 7, "fixture-device", false).await?;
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
    assert_eq!(intent["assignment_result"], "Late member result");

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
            assert_eq!(payload["assignment_result"], "Member delivered");
            Ok(())
        })
        .await?;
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

    let registration = read_reconciliation_rows(mysql, 7, "bounded-device", false).await?;
    let heartbeat = read_reconciliation_rows(mysql, 7, "bounded-device", true).await?;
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
