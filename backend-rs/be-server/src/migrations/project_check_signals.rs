// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Real queue, rule, PR index, Issue permissions and run admission. Only the
//! boundary that would deliver a message to the user's device is substituted.
use super::{isolated, seed_collaboration};
use anyhow::Result;
use brz_mysql::{Json, MysqlService};
use serde_json::{Value, json};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::Notify;
use wegent_project_coordination::project_store::Node;
use wegent_project_scheduler::{
    AssignmentTarget, AutomationEvent, AutomationHost, DispatchStatus, FeedbackHandoff,
    NativeRecovery, Scheduler, process, process_native,
};

const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[derive(Default)]
struct Device {
    hints: Mutex<std::collections::HashMap<String, String>>,
    destination: Mutex<Option<i64>>,
    selection: Mutex<Option<Value>>,
    delivered: AtomicUsize,
    offline: AtomicBool,
    hold_preparation: AtomicBool,
    preparing: Notify,
    resume_preparation: Notify,
    hold: AtomicBool,
    sent: Notify,
    acknowledged: Notify,
    wakeups: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl AutomationHost for Device {
    async fn device_alias_revision(&self, _: i64) -> Option<String> {
        Some("fixture".into())
    }

    async fn continuation_hint(&self, key: &str) -> Option<String> {
        self.hints.lock().unwrap().get(key).cloned()
    }
    async fn remember_continuation(&self, keys: &[String], run: &str, _: i64) {
        let mut hints = self.hints.lock().unwrap();
        for key in keys {
            hints.insert(key.clone(), run.to_owned());
        }
    }

    fn wake_continuation(&self, id: String) {
        self.wakeups.lock().unwrap().push(id);
    }

    async fn prepare_continuation(
        &self,
        _: &Node,
        _: &wegent_project_scheduler::ContinuationDevice,
        prompt: &str,
        selection: Option<&Value>,
    ) -> Result<Value> {
        *self.selection.lock().unwrap() = selection.cloned();
        if self.hold_preparation.swap(false, Ordering::SeqCst) {
            self.preparing.notify_one();
            self.resume_preparation.notified().await;
        }
        Ok(json!(prompt))
    }

    async fn send_continuation(
        &self,
        binding: &Node,
        device: &wegent_project_scheduler::ContinuationDevice,
        payload: Value,
    ) -> Result<()> {
        let prompt = payload.as_str().unwrap();
        *self.destination.lock().unwrap() = Some(device.record_id);
        assert_eq!(binding.task_id, "session");
        assert!(prompt.contains(SHA) && prompt.contains("Verify the current PR"));
        assert!(!prompt.contains("private"));
        anyhow::ensure!(!self.offline.load(Ordering::SeqCst), "offline");
        self.delivered.fetch_add(1, Ordering::SeqCst);
        if self.hold.swap(false, Ordering::SeqCst) {
            self.sent.notify_one();
            self.acknowledged.notified().await;
        }
        Ok(())
    }
    async fn handoff_feedback(
        &self,
        _: &AutomationEvent,
        _: &str,
        _: &str,
    ) -> Result<FeedbackHandoff> {
        unreachable!()
    }
    async fn assign(
        &self,
        _: &Node,
        _: &Node,
        _: &Node,
        _: AssignmentTarget,
        _: Value,
        _: &str,
    ) -> Result<()> {
        unreachable!()
    }
    async fn assign_group(&self, _: &Node, _: &Node, _: &Node, _: &str, _: Value) -> Result<()> {
        unreachable!()
    }
    async fn finish_dispatch(&self, _: &str, _: DispatchStatus<'_>) -> Result<()> {
        unreachable!()
    }
}

// The second project addresses the same local session by the App record
// route. It has its own project grants, Issue, hook, rule and PR index.
async fn seed_peer_binding(mysql: &MysqlService) -> Result<()> {
    mysql.execute(
        "UPDATE loop_items SET metadata=JSON_OBJECT('membership_mode','direct') WHERE id='1002'",
        (),
    ).await?;
    mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at)
         SELECT resource_type,1002,entity_type,entity_id,role,status,NOW(),NOW(),NOW()
         FROM resource_members WHERE resource_type='CloudProject' AND resource_id=1001",
        (),
    ).await?;
    mysql.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,status,source,path,created_by_user_id,metadata,description,created_at,updated_at)
         SELECT CONCAT('peer-',id),resource_type,'1002',status,source,
           IF(id='rule','pr-webhook:check:peer-hook',path),created_by_user_id,
           IF(id='rule',JSON_SET(metadata,'$.event_config.subscription_id','peer-hook'),metadata),'',NOW(),NOW()
         FROM loop_items WHERE id IN ('root','hook','rule')", (),
    ).await?;
    mysql.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,loop_item_id,task_id,task_user_id,device_id,metadata,description,created_at,updated_at)
         SELECT 'peer-binding','execution','1002','peer-root',task_id,task_user_id,'app-record-3010',metadata,'',NOW(),NOW()
         FROM loop_items WHERE id='binding'", (),
    ).await?;
    mysql.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,parent_id,public_id,sort_order,metadata,description,created_at,updated_at)
         VALUES ('peer-pointer','change_request_index','1002','peer-binding','5389dd0867b9945abd9bfa0eb9e0f5288c1a',1,JSON_OBJECT(),'',NOW(),NOW())", (),
    ).await?;
    Ok(())
}

async fn revoked_during_preparation(state: &Scheduler<'_>, device: &Device) -> Result<()> {
    let before = device.delivered.load(Ordering::SeqCst);
    device.hold_preparation.store(true, Ordering::SeqCst);
    let mut pending = Box::pin(deliver(state, "preparing", 201, SHA));
    tokio::select! {
        result = &mut pending => anyhow::bail!("Expected pending runtime preparation, got {result:?}"),
        _ = device.preparing.notified() => {}
    }
    const GRANT: &str = "UPDATE resource_members SET status=? WHERE resource_type='CloudProject'
        AND resource_id=1001 AND entity_type='user' AND entity_id='8'";
    state.mysql.execute(GRANT, ("rejected",)).await?;
    device.resume_preparation.notify_one();
    assert_eq!(pending.await?, "processed");
    assert_eq!(device.delivered.load(Ordering::SeqCst), before);
    let (failed,): (i64,) = state
        .mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type='automation_run'
         AND metadata->>'$.continuation.receipt_id'='preparing' AND status='failed'
         AND description='Project not found or membership revoked' AND storage_prefix IS NULL",
            (),
        )
        .await?;
    assert_eq!(failed, 1);
    state.mysql.execute(GRANT, ("approved",)).await?;
    Ok(())
}

async fn queued_continuations(state: &Scheduler<'_>, device: &Device) -> Result<()> {
    use std::time::Duration;
    use tokio::time::timeout;

    seed_peer_binding(state.mysql).await?;
    let before = device.delivered.load(Ordering::SeqCst);
    for (index, head, next) in [(0, "first", "next"), (1, "interrupted", "recovered")] {
        let suite = 100 + index * 2;
        device.hold.store(true, Ordering::SeqCst);
        let mut pending = Box::pin(deliver(state, head, suite, SHA));
        tokio::select! {
            result = &mut pending => anyhow::bail!("Expected pending device RPC, got {result:?}"),
            _ = device.sent.notified() => {}
        }
        // A different worker must return without acknowledging this receipt,
        // waiting for the first device, or consuming a failure retry.
        let peer = Device::default();
        let worker = Scheduler {
            mysql: state.mysql,
            credential_key: "fixture",
            host: &peer,
        };
        assert_eq!(
            timeout(
                Duration::from_secs(3),
                deliver(&worker, next, suite + 1, SHA)
            )
            .await??,
            "processing"
        );
        let (queued, active): (i64, i64) = state.mysql.fetch_one(
            "SELECT (SELECT COUNT(*) FROM loop_items WHERE id=? AND metadata->'$.attempt_count'=0
                        AND storage_prefix LIKE 'evt:due:1:%'),
                    (SELECT COUNT(*) FROM loop_items WHERE resource_type='automation_run'
                        AND metadata->>'$.event.receipt_id' IN (?,?) AND status='running')",
            (next, head, next),
        ).await?;
        assert_eq!((queued, active), (1, 1));
        assert_eq!(peer.delivered.load(Ordering::SeqCst), 0);
        if index == 0 {
            assert_eq!(deliver(&worker, "switch", 109, SHA).await?, "processing");
            assert_eq!(
                deliver_to(&worker, "tail", 110, SHA, "1002", "peer-hook").await?,
                "processing"
            );
            device.acknowledged.notify_one();
            assert_eq!(pending.await?, "processed");
            assert_eq!(*device.wakeups.lock().unwrap(), [next]);
        } else {
            drop(pending);
            state.mysql.execute(
                "UPDATE loop_items SET due_at='2000-01-01',storage_prefix=CONCAT('evt:due:1:00000946684800000000:',id)
                 WHERE id IN (?,?) AND status='processing'", (head, next),
            ).await?;
        }
        let ready = NativeRecovery::default().ready(&worker).await?;
        assert!(ready.iter().any(|id| id == next));
        if index == 0 {
            state.mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
        }
        assert_eq!(process_native(&worker, next).await?, 1);
        if index == 1 {
            assert!(ready.iter().any(|id| id == head));
            process_native(&worker, head).await?;
        } else {
            assert_eq!(peer.delivered.load(Ordering::SeqCst), 0);
            assert_eq!(*peer.wakeups.lock().unwrap(), ["switch"]);
            state.mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
            // Removing one project's route cannot strand a different project
            // that uses the same local session through an App record alias.
            state
                .mysql
                .execute(
                    "UPDATE loop_items SET status='disabled',path='' WHERE id='rule'",
                    (),
                )
                .await?;
            assert!(
                NativeRecovery::default()
                    .ready(&worker)
                    .await?
                    .iter()
                    .any(|id| id == "switch")
            );
            assert_eq!(process_native(&worker, "switch").await?, 0);
            assert_eq!(peer.delivered.load(Ordering::SeqCst), 0);
            assert_eq!(*peer.wakeups.lock().unwrap(), ["switch", "tail"]);
            assert_eq!(process_native(&worker, "tail").await?, 1);
            state.mysql.execute("UPDATE loop_items SET status='enabled',path='pr-webhook:check:hook' WHERE id='rule'",()).await?;
        }
        assert_eq!(peer.delivered.load(Ordering::SeqCst), 1);
    }
    assert_eq!(device.delivered.load(Ordering::SeqCst), before + 2);
    interrupted_continuation(state, device).await?;
    shared_alias_history(state, device).await
}

async fn interrupted_continuation(state: &Scheduler<'_>, device: &Device) -> Result<()> {
    let before = device.delivered.load(Ordering::SeqCst);
    device.hold.store(true, Ordering::SeqCst);
    let mut pending = Box::pin(deliver(state, "solo", 111, SHA));
    tokio::select! {
        result = &mut pending => anyhow::bail!("Expected pending device RPC, got {result:?}"),
        _ = device.sent.notified() => {}
    }
    let active = || {
        state.mysql.fetch_one::<_, _, (i64,)>(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type='automation_run'
         AND status='running' AND storage_prefix<>''
         AND metadata->>'$.continuation.receipt_id'='solo'",
            (),
        )
    };
    // A duplicate delivery belongs to another receipt and must not release the live RPC.
    assert_eq!(
        deliver(state, "duplicate-solo", 111, SHA).await?,
        "processed"
    );
    assert_eq!(active().await?, (1,));
    assert_eq!(*device.destination.lock().unwrap(), Some(3010));
    assert!(!device.hints.lock().unwrap().is_empty());
    // Moving an address to a new installation cannot make its first event
    // wait for an unrelated acknowledgement from the previous record.
    state
        .mysql
        .execute("UPDATE kinds SET name='old-desktop' WHERE id=3010", ())
        .await?;
    state.mysql.execute(
        "INSERT INTO kinds(id,user_id,name,kind,namespace,json,is_active)
         VALUES(3011,8,'desktop','Device','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','app')),true)",
        (),
    ).await?;
    assert_eq!(
        deliver(state, "new-installation", 112, SHA).await?,
        "processed"
    );
    assert_eq!(*device.destination.lock().unwrap(), Some(3011));
    assert_eq!(active().await?, (1,));
    drop(pending);
    state
        .mysql
        .execute(
            "UPDATE loop_items SET due_at='2000-01-01' WHERE id='solo' AND status='processing'",
            (),
        )
        .await?;
    assert_eq!(process_native(state, "solo").await?, 1);
    assert_eq!(active().await?, (0,));
    assert_eq!(device.delivered.load(Ordering::SeqCst), before + 2);
    Ok(())
}

async fn shared_alias_history(state: &Scheduler<'_>, device: &Device) -> Result<()> {
    // The peer still targets App 3010 directly. Its former address now
    // identifies both installations, but its new name is still unique.
    state
        .mysql
        .execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.deviceId','desktop') WHERE id=3010",
            (),
        )
        .await?;
    state.mysql.execute(
        r#"INSERT INTO loop_item_executions
            (loop_item_id,cloud_project_id,executor_owner_user_id,runtime_task_id,
             runtime_device_id,status,execution_payload,error_message)
         VALUES ('peer-root','1002',8,'session','app-record-3010','completed','{"runtime_selection":{"model":"earlier"}}',''),
                ('peer-root','1002',8,'session','old-desktop','completed','{"runtime_selection":{"model":"unique"}}',''),
                ('peer-root','1002',8,'session','desktop','completed','{"runtime_selection":{"model":"ambiguous"}}','')"#,
        (),
    ).await?;
    assert_eq!(
        deliver_to(state, "shared-alias", 113, SHA, "1002", "peer-hook").await?,
        "processed"
    );
    assert_eq!(*device.destination.lock().unwrap(), Some(3010));
    assert_eq!(
        device.selection.lock().unwrap().as_ref().unwrap()["modelName"],
        "unique"
    );
    Ok(())
}

async fn seed_pointer(mysql: &MysqlService) -> Result<()> {
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,parent_id,public_id,sort_order,metadata,description,created_at,updated_at) \
            VALUES ('pointer','change_request_index','1001','binding','a02125b04e1338e3cb06eeb13313df4101d7',1,JSON_OBJECT(),'',NOW(),NOW())",()).await?;
    Ok(())
}

async fn seed(mysql: &MysqlService) -> Result<()> {
    seed_collaboration(mysql).await?;
    mysql.execute(
        "INSERT INTO kinds(id,user_id,name,kind,namespace,json,is_active)
         VALUES(3010,8,'desktop','Device','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','app')),true)",
        (),
    ).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,description,status,metadata,created_at,updated_at) \
        VALUES ('1002','project','','active',JSON_OBJECT(),NOW(),NOW())",()).await?;
    let hook = json!({"source_type":"github","collection_mode":"webhook",
        "resource":{"resource_type":"repository","path":"acme/app","instance_url":"https://github.com"}});
    let rule = json!({"event_type":"change_request.checks_completed","trigger_type":"event",
        "event_config":{"subscription_id":"hook","repositories":["acme/APP.GIT"],"execution_target":"continue_binding","require_head_match":true}});
    let binding = json!({"change_requests":[{"number":9},{"provider":"github","repository":"acme/app",
        "instance_url":"https://github.com","head_commit":SHA,"number":7}]});
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,source,metadata,created_by_user_id,description,path,created_at,updated_at) \
        VALUES ('hook','incoming_hook','1001','active','github',?,7,'','',NOW(),NOW()),\
               ('rule','automation_rule','1001','enabled','',?,7,'','pr-webhook:check:hook',NOW(),NOW())",
        (Json(hook),Json(rule))).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,loop_item_id,task_id,task_user_id,device_id,metadata,description,created_at,updated_at) \
        VALUES ('binding','execution','1001','root','session',8,'desktop',?,'',NOW(),NOW())",
        (Json(binding),)).await?;
    Ok(())
}

async fn deliver(state: &Scheduler<'_>, id: &str, suite: u64, sha: &str) -> Result<String> {
    deliver_to(state, id, suite, sha, "1001", "hook").await
}

async fn deliver_to(
    state: &Scheduler<'_>,
    id: &str,
    suite: u64,
    sha: &str,
    project: &str,
    hook: &str,
) -> Result<String> {
    let envelope = json!({"collection_mode":"webhook","headers":{"x-github-event":"check_suite"},
        "payload":{"action":"completed","repository":{"full_name":"acme/app","html_url":"https://github.com/acme/app"},
            "check_suite":{"status":"completed","conclusion":"success","id":suite,"head_sha":sha,"app":{"slug":"review-bot"},
                "pull_requests":[{"number":7,"head":{"sha":sha}}],"private":"private"}}});
    state.mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source,parent_id,status,metadata,description,created_at,updated_at) \
        VALUES (?,'incoming_event',?,'github',?,'received',?,'',NOW(),NOW())",
        (id,project,hook,Json(envelope))).await?;
    // The default native worker must leave unrelated/disabled deliveries
    // for the ordinary consumer. An authorized route claims them itself.
    process_native(state, id).await?;
    let (queued,): (i64,) = state
        .mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE id=? AND status='received'",
            (id,),
        )
        .await?;
    if matches!(id, "disabled" | "other-hook") {
        assert_eq!(queued, 1);
        process(state, id).await?;
    } else {
        assert_eq!(queued, 0, "unclaimed native event {id}");
    }
    let (status, reason): (String, String) = state
        .mysql
        .fetch_one(
            "SELECT status,description FROM loop_items WHERE id=?",
            (id,),
        )
        .await?;
    assert_ne!(status, "failed", "{reason}");
    Ok(status)
}

async fn retry(mysql: &MysqlService, receipt: &str) -> Result<String> {
    let (run,version): (String,i64) = mysql.fetch_one(
        "SELECT id,version FROM loop_items WHERE resource_type='automation_run' AND status='failed' \
         AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.event.receipt_id'))=?",
        (receipt,),
    ).await?;
    let request = json!({"rule_id":"rule","run_id":run,"version":version+1});
    mysql.execute("UPDATE loop_items SET status='pending',version=version+1 WHERE id=? AND status='failed'",(run.as_str(),)).await?;
    mysql.execute("UPDATE loop_items SET status='received',storage_prefix=CONCAT('evt:due:0:',id),metadata=JSON_SET(metadata,'$.check_retry',CAST(? AS JSON),'$.attempt_count',0),version=version+1 WHERE id=? AND status='processed'",(Json(request),receipt)).await?;
    Ok(run)
}

async fn seed_mixed_rules(
    mysql: &MysqlService,
    family: &str,
    event: &str,
    ordinary_path: Option<&str>,
) -> Result<()> {
    let route = format!("pr-webhook:{family}:42");
    for (prefix, path, subscription, exact) in [
        ("strict", Some(route.as_str()), json!("42"), true),
        ("ordinary", ordinary_path, json!(42), false),
        ("unrelated", ordinary_path, json!(43), false),
    ] {
        let rule = json!({"trigger_type":"event","event_type":event,
            "event_config":{"execution_target":"continue_binding","subscription_id":subscription,"require_head_match":exact}});
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,cloud_project_id,status,path,metadata,created_by_user_id,description,created_at,updated_at)
             VALUES (?,'automation_rule','1001','enabled',?,?,7,'',NOW(),NOW())",
            (format!("{prefix}-{family}"),path,Json(rule))).await?;
    }
    Ok(())
}

async fn mixed_rules(state: &Scheduler<'_>) -> Result<()> {
    let mysql = state.mysql;
    mysql.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,status,source,metadata,created_by_user_id,description,created_at,updated_at)
         SELECT '42',resource_type,cloud_project_id,status,source,metadata,created_by_user_id,'',NOW(),NOW()
         FROM loop_items WHERE id='hook'", ()).await?;
    let pr = json!({"number":8,"head":{"sha":SHA},"mergeable":false});
    for (family, event, name, action, data, ordinary_path) in [
        (
            "check",
            "change_request.checks_failed",
            "check_suite",
            "completed",
            json!({"id":20,"status":"completed","conclusion":"failure","head_sha":SHA,"pull_requests":[pr]}),
            None,
        ),
        (
            "conflict",
            "change_request.merge_conflict",
            "pull_request",
            "synchronize",
            pr,
            Some(""),
        ),
    ] {
        seed_mixed_rules(mysql, family, event, ordinary_path).await?;
        let envelope = json!({"collection_mode":"webhook","headers":{"x-github-event":name},
            "payload":{"action":action,"repository":{"full_name":"acme/app","html_url":"https://github.com/acme/app"},(name):data}});
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,cloud_project_id,source,parent_id,status,metadata,description,created_at,updated_at)
             VALUES (?,'incoming_event','1001','github','42','received',?,'',NOW(),NOW())",
            (name,Json(envelope))).await?;
        // No binding confirms PR #8. The strict rule waits, while the ordinary
        // rule still records its own skipped run on the same delivery.
        assert_eq!(process_native(state, name).await?, 1);
        let (path, parent): (String, String) = mysql.fetch_one(
            "SELECT e.path,r.parent_id FROM loop_items e JOIN loop_items r ON r.id=e.metadata->>'$.matched_runs[0]'
             WHERE e.id=? AND e.status='unresolved' AND r.status='skipped'", (name,)).await?;
        assert!(path.starts_with("pr-wait:") && path.ends_with(SHA));
        assert_eq!(parent, format!("ordinary-{family}"));
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn only_the_current_indexed_revision_can_resume_the_authorized_task_once() -> Result<()> {
    isolated(async |mysql| {
        seed(mysql).await?;
        let device = Device::default();
        let state = Scheduler{mysql,credential_key:"fixture",host:&device};
        for (id, filter) in [
            ("disabled", "status='disabled'"),
            ("other-hook", "status='enabled',path='pr-webhook:check:other',metadata=JSON_SET(metadata,'$.event_config.subscription_id','other')"),
            ("wrong-branch", "path='pr-webhook:check:hook',metadata=JSON_SET(metadata,'$.event_config.subscription_id','hook','$.event_config.target_branches',JSON_ARRAY('main'))"),
            ("excluded", "metadata=JSON_SET(metadata,'$.event_config.target_branches',JSON_ARRAY(),'$.event_config.excluded_check_apps',JSON_ARRAY('Review-Bot'))"),
        ] {
            mysql.execute(format!("UPDATE loop_items SET {filter} WHERE id='rule'"),()).await?;
            assert_eq!(deliver(&state,id,12,SHA).await?,"processed","{id}");
            let (path,reason):(String,String) = mysql.fetch_one("SELECT path,description FROM loop_items WHERE id=?",(id,)).await?;
            assert_eq!((path.as_str(),reason.as_str()),("","No automation rule matched"));
        }
        mysql.execute("UPDATE loop_items SET metadata=JSON_REMOVE(metadata,'$.event_config.excluded_check_apps') WHERE id='rule'",()).await?;
        mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.resource.path','ACME/App.git') WHERE id='hook'",()).await?;
        assert_eq!(deliver(&state,"legacy",12,SHA).await?,"unresolved");
        let (path,):(String,) = mysql.fetch_one("SELECT path FROM loop_items WHERE id='legacy'",()).await?;
        assert_eq!(path,format!("pr-wait:a02125b04e1338e3cb06eeb13313df4101d7:{SHA}"));
        seed_pointer(mysql).await?;
        assert_eq!(deliver(&state,"stale",13,&"b".repeat(40)).await?,"unresolved");
        mysql.execute("UPDATE loop_items SET unlinked_at=NOW() WHERE id='binding'",()).await?;
        assert_eq!(deliver(&state,"unlinked",14,SHA).await?,"unresolved");
        mysql.execute("UPDATE loop_items SET unlinked_at='1970-01-01 00:00:01',deleted_at=NOW() WHERE id='binding'",()).await?;
        assert_eq!(deliver(&state,"deleted",15,SHA).await?,"unresolved");
        mysql.execute("UPDATE loop_items SET deleted_at='1970-01-01 00:00:01',cloud_project_id='1002' WHERE id='binding'",()).await?;
        assert_eq!(deliver(&state,"wrong-project",16,SHA).await?,"unresolved");
        let (runs,):(i64,) = mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE resource_type='automation_run'",()).await?;
        assert_eq!(runs,0);
        mysql.execute("UPDATE loop_items SET cloud_project_id='1001' WHERE id='binding'",()).await?;
        mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
        deliver(&state,"revoked",17,SHA).await?;
        assert_eq!(device.delivered.load(Ordering::SeqCst), 0);
        mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
        // Recover the newest model across the device name and record route,
        // excluding newer history for another owner or device.
        mysql.execute(
            r#"INSERT INTO loop_item_executions
                (loop_item_id,cloud_project_id,executor_owner_user_id,runtime_task_id,
                 runtime_device_id,status,execution_payload,error_message)
             VALUES ('root','1001',8,'session','desktop','completed','{"runtime_selection":{"model":"old"}}',''),
                    ('root','1001',8,'session','app-record-3010','completed','{"runtime_selection":{"model":"current"}}',''),
                    ('root','1001',7,'session','desktop','completed','{}',''),
                    ('root','1001',8,'session','other','completed','{}','')"#,
            (),
        ).await?;
        mysql.execute("UPDATE loop_items SET status='received',path='',version=version+1 WHERE id='legacy' AND path=?", (path,)).await?;
        let (first,second) = tokio::join!(Box::pin(process(&state,"legacy")),Box::pin(deliver(&state,"second",12,SHA)));
        assert_eq!(first?,1);
        assert_eq!(second?,"processed");
        let (status,path):(String,String) = mysql.fetch_one("SELECT status,path FROM loop_items WHERE id='legacy'",()).await?;
        assert_eq!((status.as_str(),path.as_str()),("processed",""));
        assert_eq!(device.delivered.load(Ordering::SeqCst),1);
        assert_eq!(device.selection.lock().unwrap().as_ref().unwrap()["modelName"], "current");
        let (count,):(i64,) = mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE resource_type='automation_run' AND status='succeeded' AND backend_task_id IS NULL",()).await?;
        assert_eq!(count,1);
        device.offline.store(true,Ordering::SeqCst);
        assert_eq!(deliver(&state,"offline",18,SHA).await?,"processed");
        assert_eq!(deliver(&state,"moved",19,SHA).await?,"processed");
        device.offline.store(false,Ordering::SeqCst);
        let run = retry(mysql,"offline").await?;
        let ready = NativeRecovery::default().ready(&state).await?;
        assert!(ready.iter().any(|id| id == "offline"));
        for phase in ["failed", "processing"] {
            // A live lease and retry backoff are not ready. Expired entries
            // resume through the same bounded range as a new receipt.
            for offset in [60, -60] {
                let due = chrono::Utc::now().naive_utc() + chrono::Duration::seconds(offset);
                let key = format!("evt:due:1:{:020}:offline", due.and_utc().timestamp_micros());
                mysql.execute("UPDATE loop_items SET status=?,due_at=?,storage_prefix=? WHERE id='offline'",
                    (phase,due,key)).await?;
                let due_ids = NativeRecovery::default().ready(&state).await?;
                assert_eq!(due_ids.iter().any(|id| id == "offline"),offset < 0);
            }
        }
        // A previous Python worker may commit after the new worker has
        // already recovered once. Its lease only has a metadata timestamp.
        let mut recovery = NativeRecovery::default();
        recovery.index_outstanding(&state).await?;
        // Old consumers leave an existing ready key in place when claiming.
        for (age, key) in [(30, None), (900, None), (30, Some("evt:due:0:py:offline")), (900, Some("evt:due:0:py:offline"))] {
            let start = chrono::Utc::now().naive_utc() - chrono::Duration::seconds(age);
            mysql.execute("UPDATE loop_items SET status='processing',due_at='1970-01-01 00:00:01',
                storage_prefix=?,metadata=JSON_SET(metadata,'$.processing_started_at',?)
                WHERE id='offline'", (key, start.format("%Y-%m-%dT%H:%M:%S%.6f").to_string())).await?;
            recovery.index_outstanding(&state).await?;
            let (indexed,): (i64,) = mysql.fetch_one(
                "SELECT COUNT(*) FROM loop_items WHERE id='offline' AND storage_prefix IS NOT NULL
                 AND ABS(TIMESTAMPDIFF(SECOND, ?, due_at) - 300) <= 1", (start,)
            ).await?;
            assert_eq!(indexed, 1);
            let due_ids = recovery.ready(&state).await?;
            assert_eq!(due_ids.iter().any(|id| id == "offline"), age > 300);
        }
        let recover = async {
            let mut total = 0;
            for id in ready {
                total += process_native(&state, &id).await?;
            }
            anyhow::Ok(total)
        };
        let (first, second) = tokio::join!(Box::pin(process_native(&state,"offline")),Box::pin(recover));
        assert_eq!(first? + second?,1);
        let (cleared,):(i64,) = mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE id='offline' AND status='processed' AND storage_prefix IS NULL",()).await?;
        assert_eq!(cleared,1);
        let (status,):(String,) = mysql.fetch_one("SELECT status FROM loop_items WHERE id=?",(run,)).await?;
        assert_eq!(status,"succeeded");
        let stale = retry(mysql,"moved").await?;
        mysql.execute("UPDATE loop_items SET version=version+1 WHERE id='binding'",()).await?;
        assert_eq!(process(&state,"moved").await?,0);
        let (status,):(String,) = mysql.fetch_one("SELECT status FROM loop_items WHERE id=?",(stale,)).await?;
        assert_eq!(status,"failed");
        assert_eq!(device.delivered.load(Ordering::SeqCst),2);
        revoked_during_preparation(&state, &device).await?;
        queued_continuations(&state, &device).await?;
        mixed_rules(&state).await?;
        Ok(())
    }).await
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn native_recovery_supports_generated_prefix_and_missing_status_index() -> Result<()> {
    isolated(async |mysql| {
        seed(mysql).await?;
        mysql.execute(
            "UPDATE loop_items SET storage_prefix=CONCAT('fixture:',id) WHERE storage_prefix IS NULL",
            (),
        ).await?;
        mysql.execute(
            "ALTER TABLE loop_items DROP INDEX storage_prefix, DROP INDEX idx_loop_items_status,
             MODIFY storage_prefix VARCHAR(512) NOT NULL DEFAULT '',
             ADD unique_storage_prefix VARCHAR(512) GENERATED ALWAYS AS (NULLIF(storage_prefix,'')) VIRTUAL,
             ADD UNIQUE INDEX uniq_loop_items_storage_prefix (unique_storage_prefix)",
            (),
        ).await?;
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,status,description,metadata,created_at,updated_at)
             VALUES ('receipt','incoming_event','received','',JSON_OBJECT('native_dispatch',true),NOW(),NOW()),
                    ('other','incoming_event','processed','',JSON_OBJECT(),NOW(),NOW())",
            (),
        ).await?;
        let device = Device::default();
        let state = Scheduler { mysql, credential_key: "fixture", host: &device };
        let mut recovery = NativeRecovery::default();
        assert_eq!(recovery.index_outstanding(&state).await?, 1);
        assert_eq!(recovery.ready(&state).await?, ["receipt"]);
        mysql.execute("UPDATE loop_items SET status='processed' WHERE id='receipt'", ()).await?;
        assert!(recovery.ready(&state).await?.is_empty());
        let (empty,): (i64,) = mysql.fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE id IN ('receipt','other')
             AND storage_prefix='' AND unique_storage_prefix IS NULL",
            (),
        ).await?;
        assert_eq!(empty, 2);
        seed_pointer(mysql).await?;
        queued_continuations(&state, &device).await?;
        Ok(())
    }).await
}
