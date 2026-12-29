// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Exercise the normal creation event and the shared CP permission queries on
//! migrated MySQL. No external board or account is involved.

use super::{isolated, seed_collaboration};
use crate::cloud_projects::issue_creation::{delivery::dispatch_events, handoff_feedback, triage};
use anyhow::Result;
use brz_mysql::{Json, MysqlService};
use serde_json::{Value, json};
use wegent_project_scheduler::{AutomationEvent, FeedbackHandoff};

async fn project_app(mysql: &MysqlService) -> Result<std::sync::Arc<crate::state::AppState>> {
    let service = super::project_mysql(mysql).await?;
    Ok(crate::app_test_support::app(service))
}

fn event() -> AutomationEvent {
    AutomationEvent {
        event_type: "task.created".into(),
        project_id: "1001".into(),
        subject_id: "root".into(),
        source: "wework".into(),
        actor_user_id: 7,
        subject_type: "task".into(),
        event_id: wegent_storage::s3_signing::hex_sha256(br#"["task.created","hook","root"]"#)
            [..36]
            .into(),
        subscription_id: "hook".into(),
        payload: json!({"id":"root","cloud_project_id":"1001","created_by_user_id":7,
            "assignee_user_id":null, "assignment_history":[],
            "title":"private-title","description":"https://example.invalid/private",
            "tags":["private-tag","feedback:area:assistant","feedback:symptom:failed","feedback:evidence:steps"]}),
    }
}

async fn seed(mysql: &MysqlService, event: &AutomationEvent) -> Result<()> {
    seed_collaboration(mysql).await?;
    mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.tags',CAST(? AS JSON)) WHERE id='root'", (event.payload["tags"].to_string(),)).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,description,name,project_key,next_item_number,status,metadata,created_by_user_id,created_at,updated_at) \
        VALUES ('1002','project','','Destination','DST',1,'active',JSON_OBJECT('membership_mode','direct','default_issue_security','related'),7,NOW(),NOW())", ()).await?;
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at) \
        VALUES ('CloudProject',1002,'workspace','2001','Owner','approved',NOW(),NOW(),NOW()),('CloudProject',1002,'user','7','Maintainer','approved',NOW(),NOW(),NOW()),('CloudProject',1002,'user','8','Developer','approved',NOW(),NOW(),NOW())", ()).await?;
    let destination = json!({"project_id":"1002","automation_id":"accept"});
    let mut target = json!({"event_type":"task.created","trigger_type":"event",
        "dispatch_target":{"kind":"human","id":"7","name":"qa-owner"},
        "event_config":{"execution_target":"existing_issue","tags":["feedback-candidate"]}});
    let mut source = target.clone();
    source["event_config"] =
        json!({"execution_target":"existing_issue","feedback_handoff":destination});
    source["feedback_handoff_grant"] = json!({"source_project_id":"1001","source_rule_id":"source",
        "user_id":8,"revision":"authorized","destination":destination});
    target["timezone"] = json!("UTC");
    mysql.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,status,metadata,created_by_user_id,description,created_at,updated_at) \
        VALUES ('source','automation_rule','1001','enabled',?,7,'Source',NOW(),NOW()), ('accept','automation_rule','1002','enabled',?,8,'Target',NOW(),NOW())",
        (Json(source),Json(target))).await?;
    let envelope = json!({"collection_mode":"internal","automation_id":"source",
        "feedback_handoff_revision":"authorized","actor_user_id":event.actor_user_id,"payload":event.payload,
        "normalized_events":[{"event_type":"task.created","subject":{"type":"task","id":event.subject_id}}]});
    mysql.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,source,parent_id,public_id,status,metadata,created_by_user_id,title,description,created_at,updated_at,storage_prefix) \
        VALUES ('hook','incoming_hook','1001','wework',NULL,'source-hook','active',JSON_OBJECT(),7,'','',NOW(),NOW(),NULL),\
        ('source-event','incoming_event','1001','wework','hook',?,'received',?,7,'task.created','',NOW(),NOW(),?)",
        (event.event_id.as_str(), Json(envelope), wegent_project_scheduler::ready_event_key(&event.event_id))).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn delayed_creation_preserves_a_newer_assignment() -> Result<()> {
    isolated(async |mysql| {
        let mut receipt = event();
        receipt.payload["assignee_user_id"] = json!(7);
        receipt.payload["assignment_history"] = json!([{"to_type":"user","to_id":"7"}]);
        seed(mysql, &receipt).await?;
        let state = project_app(mysql).await?;
        // The user assigned to a colleague and back. The current owner alone
        // cannot distinguish this from the implicit creator assignment.
        mysql.execute(
            "UPDATE loop_items SET assignee_user_id=7,version=3,metadata=JSON_SET(metadata,'$.assignment_history',CAST(? AS JSON)) WHERE id='root'",
            (json!([{"to_type":"user","to_id":"7"},{"to_type":"user","to_id":"8"},{"to_type":"user","to_id":"7"}]).to_string(),),
        ).await?;
        mysql.execute(
            "UPDATE loop_items SET metadata=JSON_REMOVE(metadata,'$.feedback_handoff_revision') WHERE id='source-event'", (),
        ).await?;
        mysql.execute(
            "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.dispatch_target.id','8') WHERE id='source'", (),
        ).await?;
        assert_eq!(state.automation().process_issue_automation("source-event").await?, 1);
        let (status,): (String,) = mysql.fetch_one(
            "SELECT status FROM loop_items WHERE resource_type='automation_run' AND parent_id='source'", (),
        ).await?;
        assert_eq!(status, "skipped");
        let assignment: (i32, i64) = mysql.fetch_one(
            "SELECT assignee_user_id,version FROM loop_items WHERE id='root'", (),
        ).await?;
        assert_eq!(assignment, (7, 3));
        state.mysql.close().await;
        Ok(())
    }).await
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn candidate_requires_current_dual_authority_and_keeps_one_event_across_replays() -> Result<()>
{
    isolated(async |mysql| {
        let event = event();
        seed(mysql, &event).await?;
        let state = project_app(mysql).await?;
        // Hold the destination worker to prove the source finishes as soon as
        // the durable event is committed, without awaiting destination work.
        let (sender, mut inbox) = tokio::sync::mpsc::channel(2);
        state.issue_automation_events.sender.set(sender).unwrap();
        let deliver = || handoff_feedback(state.resource_lookup(),&state.erp,&state.issue_automation_events.sender,&event,"source","authorized");
        // The original rule creator still has both grants, its current editor does not.
        assert_eq!(deliver().await?, FeedbackHandoff::Unavailable);
        mysql.execute("UPDATE resource_members SET role='Maintainer' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
        mysql.execute("UPDATE resource_members SET role='Viewer' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1002",()).await?;
        assert_eq!(deliver().await?, FeedbackHandoff::Unavailable);
        mysql.execute("UPDATE resource_members SET role='Developer' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1002",()).await?;
        assert_eq!(handoff_feedback(state.resource_lookup(),&state.erp,&state.issue_automation_events.sender,&event,"source","previous").await?, FeedbackHandoff::Stale);
        mysql.execute("UPDATE loop_items SET status='disabled' WHERE id='hook'",()).await?;
        assert_eq!(deliver().await?, FeedbackHandoff::Unavailable);
        mysql.execute("UPDATE loop_items SET status='active' WHERE id='hook'",()).await?;
        for (project, rule) in [("1001","source"), ("1002","accept")] {
            mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.workflow_automation_id',?) WHERE id=?", (rule,project)).await?;
            assert_eq!(deliver().await?, FeedbackHandoff::Unavailable);
            mysql.execute("UPDATE loop_items SET metadata=JSON_REMOVE(metadata,'$.workflow_automation_id') WHERE id=?", (project,)).await?;
        }
        let (count,):(i64,)=mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE cloud_project_id='1002' AND resource_type='task'",()).await?;
        assert_eq!(count,0);
        let (first,second)=tokio::join!(Box::pin(state.automation().process_issue_automation("source-event")),Box::pin(deliver()));
        assert_eq!((first?,second?),(1,FeedbackHandoff::Delivered));
        let (source,):(Json<Value>,)=mysql.fetch_one("SELECT metadata FROM loop_items WHERE id='source'",()).await?;
        assert_eq!(source.0["last_feedback_handoff_status"],"delivered");
        let (status,run):(String,Json<Value>)=mysql.fetch_one("SELECT status,metadata FROM loop_items WHERE resource_type='automation_run' AND parent_id='source'",()).await?;
        assert_eq!(status,"succeeded");
        assert_eq!(run.0["feedback_handoff_status"],"delivered");
        let candidates:Vec<(String,String,Json<Value>,i32)>=mysql.fetch_all(
            "SELECT title,description,metadata,created_by_user_id FROM loop_items WHERE cloud_project_id='1002' AND resource_type='task'",()).await?;
        assert_eq!(candidates.len(),1);
        let (title,description,metadata,creator) = &candidates[0];
        assert_eq!(*creator,8);
        assert_eq!(metadata.0["security_level"],"related");
        assert_eq!(metadata.0["tags"],json!(["feedback-candidate"]));
        assert!(!format!("{title}{description}{}",metadata.0).contains("private"));
        let (next,):(i64,) = mysql.fetch_one("SELECT next_item_number FROM loop_items WHERE id='1002'",()).await?;
        assert_eq!(next,2);
        assert_eq!(inbox.len(),1);
        let (status,):(String,)=mysql.fetch_one("SELECT status FROM loop_items WHERE cloud_project_id='1002' AND resource_type='incoming_event'",()).await?;
        assert_eq!(status,"queued");
        inbox.close();
        dispatch_events(std::sync::Arc::downgrade(state.automation()),inbox).await;
        let events: Vec<(String, Json<Value>)> = mysql.fetch_all("SELECT status,metadata FROM loop_items WHERE cloud_project_id='1002' AND resource_type='incoming_event'",()).await?;
        assert_eq!(events.len(),1);
        assert_eq!(events[0].0,"processed");
        let receipt = &events[0].1.0;
        assert_eq!(receipt["automation_id"],"accept");
        assert!(receipt.get("feedback_handoff_revision").is_none());
        assert_eq!(receipt["matched_runs"].as_array().map(Vec::len),Some(1));
        assert!(!receipt.to_string().contains("private"));
        let (status,accepted):(String,Json<Value>)=mysql.fetch_one("SELECT status,metadata FROM loop_items WHERE resource_type='automation_run' AND parent_id='accept'",()).await?;
        assert_eq!(status,"succeeded");
        assert!(receipt["payload"]["created_at"].is_string());
        assert_eq!(accepted.0["event"]["payload"]["created_at"],receipt["payload"]["created_at"]);
        mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1002",()).await?;
        assert_eq!(deliver().await?, FeedbackHandoff::Unavailable);
        state.mysql.close().await;
        Ok(())
    }).await
}

async fn seed_classifier(mysql: &MysqlService) -> Result<()> {
    let mut event = event();
    event.payload["tags"] = json!([]);
    seed(mysql, &event).await?;
    // The production claim writer loads the complete dispatching user.
    mysql
        .execute(
            "UPDATE users SET git_info=JSON_OBJECT(),created_at=NOW(),updated_at=NOW() WHERE id=7",
            (),
        )
        .await?;
    mysql.execute("UPDATE loop_items SET title='private-title', metadata=JSON_REMOVE(metadata,'$.tags') WHERE id='root'",()).await?;
    mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.dispatch_target',JSON_OBJECT('kind','agent','id','3001','name','Triage')) WHERE id='source'",()).await?;
    // The source dispatcher has no membership in the destination. Only
    // user 8 has authority for the handoff and receives the candidate there.
    // Move the destination out of the source owner's workspace as well.
    // Rejecting a direct membership does not revoke inherited authority.
    mysql.execute("INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (9,'target-owner','fixture','user','local','{}',true)", ()).await?;
    mysql.execute("INSERT INTO kinds (id,user_id,name,kind,namespace,json,is_active) VALUES (2002,9,'target-space','CollaborationWorkspace','default',JSON_OBJECT(),true)", ()).await?;
    mysql.execute("UPDATE resource_members SET entity_id='2002' WHERE resource_type='CloudProject' AND resource_id=1002 AND entity_type='workspace' AND entity_id='2001'",()).await?;
    mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='CloudProject' AND resource_id=1002 AND entity_type='user' AND entity_id='7'",()).await?;
    let permission: Option<(Option<i64>, Option<i64>)> = mysql
        .fetch_optional(
            wegent_project_coordination::cloud_projects::project_permission_statement(7, 1002),
            (),
        )
        .await?;
    assert!(
        permission.is_none(),
        "the dispatcher must not have destination access"
    );
    mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.dispatch_target',JSON_OBJECT('kind','human','id','8','name','qa-observer')) WHERE id='accept'",()).await?;
    mysql.execute("UPDATE resource_members SET role='Maintainer' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
    mysql.execute("INSERT INTO kinds (id,user_id,name,kind,namespace,json,is_active) VALUES \
        (4001,7,'native-device','Device','default',JSON_OBJECT('spec',JSON_OBJECT('deviceId','native-device','deviceType','local')),true)",()).await?;
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at) VALUES \
        ('Workspace',2001,'project_agent','3001','Developer','approved',NOW(),NOW(),NOW()),\
        ('Device',4001,'workspace','2001','Developer','approved',NOW(),NOW(),NOW()),\
        ('Device',4001,'project','1001','Developer','approved',NOW(),NOW(),NOW())",()).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,title,description,status,device_id,created_by_user_id,metadata,created_at,updated_at) VALUES \
        ('3001','chat_agent','1001','Triage','','active','native-device',7,JSON_OBJECT('runtime','codex','authorization_version',3),NOW(),NOW())",()).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn unlabelled_feedback_needs_the_original_live_dispatch_and_cannot_be_reclassified()
-> Result<()> {
    use crate::background_jobs::project::runtime_rpc;
    use wegent_project_polling::PendingEvents;
    use wegent_runtime_execution::execution_aggregate::set_automation_run_status;
    isolated(async |mysql| {
        seed_classifier(mysql).await?;
        let state = project_app(mysql).await?;
        let (sender, mut inbox) = tokio::sync::mpsc::channel(1);
        state.issue_automation_events.sender.set(sender).unwrap();
        assert_eq!(state.automation().process_issue_automation("source-event").await?,1);
        let (run_id,status,reason,run):(String,String,String,Json<Value>)=mysql.fetch_one(
            "SELECT id,status,COALESCE(description,''),metadata FROM loop_items WHERE resource_type='automation_run' AND parent_id='source'",()).await?;
        assert_eq!(status,"queued","{reason}");
        assert_eq!(run.0["feedback_handoff_status"],"unclassified");
        assert!(run.0.get("first_started_at").is_none());
        assert!(inbox.is_empty());
        let (id,task,device,intent):(i64,String,String,String)=mysql.fetch_one(
            "SELECT id,runtime_task_id,execution_device_id,execution_payload FROM loop_item_executions WHERE loop_item_id='root'",()).await?;
        let intent:Value=serde_json::from_str(&intent)?;
        let origin=&intent["runtime_request"]["origin"];
        assert_eq!(origin["feedback_classification"],true);
        assert_eq!(origin["type"],"board_task");
        assert_eq!(origin["executionId"],id);
        assert_eq!(origin["event"]["subject_id"],"root");
        assert_eq!(origin["event"]["source"],"wework");
        // Simulate only the device starting the original dispatch. The
        // scheduler, signing path, grants, transaction and receipts are real.
        mysql.execute("UPDATE loop_item_executions SET status='running',runtime_device_id=execution_device_id,started_at=UTC_TIMESTAMP(6),lease_expires_at=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?",(id,)).await?;
        let (first_start,):(chrono::NaiveDateTime,)=mysql.fetch_one("SELECT started_at FROM loop_item_executions WHERE id=?",(id,)).await?;
        mysql.with_transaction(async |tx| {
            set_automation_run_status(tx, Some(&run_id), "running", Some(first_start)).await?;
            set_automation_run_status(tx, Some(&run_id), "running", Some(first_start + chrono::Duration::seconds(5))).await
        }).await?;
        let (started,):(Json<Value>,)=mysql.fetch_one("SELECT metadata FROM loop_items WHERE id=?",(run_id.as_str(),)).await?;
        assert_eq!(started.0["first_started_at"],first_start.and_utc().to_rfc3339());
        let user = mysql.fetch_one(crate::user_reader::USER_BY_ID_QUERY,(7_i64,)).await?;
        let wire = runtime_rpc::direct_execution(state.resource_lookup(),&state.auth, runtime_rpc::DirectExecution { user: &user, task_id: &task, device_id: &device, message: "Classify", selection: None, device_manager_execution_id: None, project_group_execution: false, offer: &Default::default(), issue_run: None, feedback_execution_id: Some(id) }).await?;
        let token = wire["auth_token"].as_str().unwrap();
        let principal=||triage::Principal::verify(&state.auth,token).unwrap();
        let ordinary=runtime_rpc::direct_execution(state.resource_lookup(),&state.auth, runtime_rpc::DirectExecution { user: &user, task_id: &task, device_id: &device, message: "Other", selection: None, device_manager_execution_id: None, project_group_execution: false, offer: &Default::default(), issue_run: None, feedback_execution_id: None }).await?;
        assert!(triage::Principal::verify(&state.auth,ordinary["auth_token"].as_str().unwrap()).is_none());
        assert!(triage::Principal::verify(&state.auth,&format!("{token}x")).is_none());
        let body=json!({"execution_id":id,"task_id":task,"device_id":device,
            "area":"assistant","symptom":"failed","evidence":"steps"});
        let submit=|input:Value|Box::pin(triage::classify(&state.mysql,&state.redis,&state.entity_resolvers,&state.erp,&state.issue_automation_events.sender,principal(),"1001","root",serde_json::from_value(input).unwrap()));
        for (field,bad) in [("execution_id",json!(id+1)),("device_id",json!("other")),("task_id",json!("other")),("area",json!("private"))] {
            let mut invalid=body.clone();
            invalid[field]=bad;
            assert!(submit(invalid).await.is_err());
        }
        mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.tags',JSON_ARRAY('feedback:symptom:slow')) WHERE id='root'",()).await?;
        assert!(submit(body.clone()).await.is_err());
        mysql.execute("UPDATE loop_items SET metadata=JSON_REMOVE(metadata,'$.tags') WHERE id='root'",()).await?;
        mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.matched_runs',JSON_ARRAY('other')) WHERE id='source-event'",()).await?;
        assert!(submit(body.clone()).await.is_err());
        mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.matched_runs',JSON_ARRAY(?)) WHERE id='source-event'",(run_id.as_str(),)).await?;
        mysql.execute("UPDATE loop_item_executions SET lease_expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=?",(id,)).await?;
        assert!(submit(body.clone()).await.is_err());
        mysql.execute("UPDATE loop_item_executions SET lease_expires_at=UTC_TIMESTAMP(6)+INTERVAL 5 MINUTE WHERE id=?",(id,)).await?;
        mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.feedback_handoff_grant.revision','renewed') WHERE id='source'",()).await?;
        assert!(submit(body.clone()).await.is_err());
        mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.feedback_handoff_grant.revision','authorized') WHERE id='source'",()).await?;
        mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='Workspace' AND entity_type='project_agent'",()).await?;
        assert!(submit(body.clone()).await.is_err());
        mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type='Workspace' AND entity_type='project_agent'",()).await?;
        assert!(inbox.is_empty());
        // Represent a fast callback before the creation handler's final write.
        mysql.execute("UPDATE loop_items SET status='processing',due_at=UTC_TIMESTAMP(6)+INTERVAL 1 MINUTE, \
            metadata=JSON_REMOVE(metadata,'$.matched_runs','$.reason') WHERE id='source-event'",()).await?;
        // A full wake-up queue must not hold either caller behind the worker.
        state.issue_automation_events.sender.get().unwrap().try_send("busy".to_owned()).unwrap();
        let (first, second)=tokio::time::timeout(std::time::Duration::from_secs(8),async {
            tokio::join!(submit(body.clone()), submit(body.clone()))
        }).await?;
        for result in [first,second] {
            assert_eq!(result.map_err(|error|anyhow::anyhow!("{:?}",error.body_json()))?,json!({"status":"delivered"}));
        }
        let mut changed=body.clone();
        changed["evidence"]=json!("log");
        assert!(submit(changed).await.is_err());
        assert_eq!(inbox.len(),1);
        assert_eq!(inbox.try_recv().unwrap(),"busy");
        let gateway = state.automation();
        let scheduler = wegent_project_scheduler::Scheduler {
            mysql: &state.mysql,
            credential_key: "fixture",
            host: gateway.as_ref(),
        };
        let candidates = wegent_project_scheduler::NativeRecovery::default().ready(&scheduler).await?;
        let (target,):(String,)=mysql.fetch_one("SELECT id FROM loop_items WHERE resource_type='incoming_event' AND cloud_project_id='1002'",()).await?;
        assert_eq!(candidates, [target]);
        assert_eq!(state.automation().process_pending().await?,1);
        let (status,):(String,)=mysql.fetch_one("SELECT status FROM loop_items WHERE resource_type='incoming_event' AND cloud_project_id='1002'",()).await?;
        assert_eq!(status,"processed");
        // A recovered original event must retain the accepted classification.
        mysql.execute("UPDATE loop_items SET status='received' WHERE id='source-event'",()).await?;
        assert_eq!(state.automation().process_issue_automation("source-event").await?,1);
        let (source,):(Json<Value>,)=mysql.fetch_one("SELECT metadata FROM loop_items WHERE id='source'",()).await?;
        assert_eq!(source.0["last_feedback_handoff_status"],"delivered");
        let (run,):(Json<Value>,)=mysql.fetch_one("SELECT metadata FROM loop_items WHERE resource_type='automation_run' AND parent_id='source'",()).await?;
        assert_eq!(run.0["feedback_handoff_status"],"delivered");
        assert_eq!(run.0["feedback_classification"],json!({"area":"assistant","symptom":"failed","evidence":"steps"}));
        assert_eq!(run.0["first_started_at"],first_start.and_utc().to_rfc3339());
        assert_eq!(submit(body.clone()).await.unwrap(),json!({"status":"delivered"}));
        let candidates:Vec<(String,Json<Value>)>=mysql.fetch_all(
            "SELECT title,metadata FROM loop_items WHERE resource_type='task' AND cloud_project_id='1002'",()).await?;
        assert_eq!(candidates.len(),1);
        assert_eq!(candidates[0].0,"反馈候选 · 个人助理 · 操作失败");
        assert_eq!(candidates[0].1.0["tags"],json!(["feedback-candidate"]));
        assert!(!candidates[0].1.0.to_string().contains("private"));
        let (access,):(String,)=mysql.fetch_one("SELECT status FROM resource_members WHERE resource_type='CloudProject' AND resource_id=1002 AND entity_type='user' AND entity_id='7'",()).await?;
        assert_eq!(access,"rejected");
        mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='CloudProject' AND resource_id=1002 AND entity_type='user' AND entity_id='8'",()).await?;
        assert!(submit(body.clone()).await.is_err());
        mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type='CloudProject' AND resource_id=1002 AND entity_type='user' AND entity_id='8'",()).await?;
        assert_eq!(submit(body.clone()).await.unwrap(),json!({"status":"delivered"}));
        mysql.execute("UPDATE loop_item_executions SET status='completed' WHERE id=?",(id,)).await?;
        assert!(submit(body).await.is_err());
        state.mysql.close().await;
        Ok(())
    }).await
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn feedback_retry_reuses_assignment_but_only_enqueues_one_new_execution() -> Result<()> {
    use wegent_project_scheduler::{NativeRecovery, Scheduler, process_native};
    isolated(async |mysql| {
        seed_classifier(mysql).await?;
        let state = project_app(mysql).await?;
        let scheduler = Scheduler {
            mysql: &state.mysql,
            credential_key: "fixture",
            host: state.automation().as_ref(),
        };
        // Unrelated deliveries must neither starve recovery nor be claimed by it.
        mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source,parent_id,status,title,description,metadata,created_at,updated_at) \
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<80) \
            SELECT CONCAT('other-',n),'incoming_event','1001','wework','hook','received','task.created','',JSON_OBJECT(),NOW(),NOW() FROM seq", ()).await?;
        let mut recovery = NativeRecovery::default();
        // The very first page must reach the receipt past unrelated history.
        let ready = recovery.ready(&scheduler).await?;
        assert_eq!(ready, ["source-event"]);
        assert_eq!(process_native(&scheduler, &ready[0]).await?, 1);
        assert!(recovery.ready(&scheduler).await?.is_empty());
        let (unclaimed,):(i64,)=mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE id LIKE 'other-%' AND status='received'",()).await?;
        assert_eq!(unclaimed, 80);
        let (run,): (String,) = mysql.fetch_one(
            "SELECT id FROM loop_items WHERE resource_type='automation_run' AND parent_id='source' AND status='queued'",()
        ).await?;
        for revoke in [false,true] {
            let (floor,): (i64,) = mysql.fetch_one(
                "SELECT id FROM loop_item_executions WHERE automation_run_id=? AND status='queued'",(run.as_str(),)
            ).await?;
            mysql.execute("UPDATE loop_item_executions SET status='failed',completed_at=UTC_TIMESTAMP(6) WHERE id=?",(floor,)).await?;
            mysql.execute("UPDATE loop_items SET status='pending',version=version+1,metadata=JSON_SET(metadata,'$.retry_execution_floor_id',?) WHERE id=?",(floor,run.as_str())).await?;
            let (version,): (i64,) = mysql.fetch_one("SELECT version FROM loop_items WHERE id=?",(run.as_str(),)).await?;
            let retry=json!({"rule_id":"source","run_id":run,"version":version});
            mysql.execute("UPDATE loop_items SET status='received',version=version+1,metadata=JSON_SET(metadata,'$.feedback_retry',CAST(? AS JSON),'$.attempt_count',0) WHERE id='source-event'",(Json(retry),)).await?;
            if revoke {
                mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.feedback_handoff_grant.revision','revoked') WHERE id='source'",()).await?;
            }
            let (a,b)=tokio::join!(Box::pin(process_native(&scheduler,"source-event")),Box::pin(process_native(&scheduler,"source-event")));
            assert_eq!(a?+b?,usize::from(!revoke));
            let (status,reason):(String,String)=mysql.fetch_one("SELECT status,COALESCE(description,'') FROM loop_items WHERE id=?",(run.as_str(),)).await?;
            assert_eq!(status,if revoke {"failed"} else {"queued"},"{reason}");
            let (count,):(i64,)=mysql.fetch_one("SELECT COUNT(*) FROM loop_item_executions WHERE automation_run_id=?",(run.as_str(),)).await?;
            assert_eq!(count,2);
            if !revoke {
                let attempt: (i64, i64) = mysql.fetch_one(
                    "SELECT previous_execution_id,attempt_no FROM loop_item_executions WHERE automation_run_id=? AND status='queued'",
                    (run.as_str(),),
                ).await?;
                assert_eq!(attempt, (floor, 2));
            }
        }
        state.mysql.close().await;
        Ok(())
    }).await
}
