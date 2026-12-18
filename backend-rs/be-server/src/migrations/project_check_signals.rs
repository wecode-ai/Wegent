// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Real queue, rule, PR index, Issue permissions and run admission. Only the
//! boundary that would deliver a message to the user's device is substituted.
use super::{isolated, seed_collaboration};
use anyhow::Result;
use brz_mysql::{Json, MysqlService};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use wegent_project_coordination::project_store::Node;
use wegent_project_scheduler::{
    AssignmentTarget, AutomationEvent, AutomationHost, DispatchStatus, FeedbackHandoff, Scheduler,
    process,
};

const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct Device(AtomicUsize);

#[async_trait::async_trait]
impl AutomationHost for Device {
    async fn continue_task(&self, binding: &Node, prompt: &str, _: Option<&Value>) -> Result<()> {
        assert_eq!(binding.task_id, "session");
        assert!(prompt.contains(SHA) && prompt.contains("Verify the current PR"));
        assert!(!prompt.contains("private"));
        self.0.fetch_add(1, Ordering::SeqCst);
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

async fn seed(mysql: &MysqlService) -> Result<()> {
    seed_collaboration(mysql).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,description,status,metadata,created_at,updated_at) \
        VALUES ('1002','project','','active',JSON_OBJECT(),NOW(),NOW())",()).await?;
    let hook = json!({"source_type":"github","collection_mode":"webhook",
        "resource":{"resource_type":"repository","path":"acme/app","instance_url":"https://github.com"}});
    let rule = json!({"event_type":"change_request.checks_completed","trigger_type":"event",
        "event_config":{"subscription_id":"hook","execution_target":"continue_binding","require_head_match":true}});
    let binding = json!({"change_requests":[{"number":9},{"provider":"github","repository":"acme/app",
        "instance_url":"https://github.com","head_commit":SHA,"number":7}]});
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,source,metadata,created_by_user_id,description,created_at,updated_at) \
        VALUES ('hook','incoming_hook','1001','active','github',?,7,'',NOW(),NOW()),\
               ('rule','automation_rule','1001','enabled','',?,7,'',NOW(),NOW())",
        (Json(hook),Json(rule))).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,loop_item_id,task_id,task_user_id,device_id,metadata,description,created_at,updated_at) \
        VALUES ('binding','execution','1001','root','session',8,'desktop',?,'',NOW(),NOW())",
        (Json(binding),)).await?;
    Ok(())
}

async fn deliver(state: &Scheduler<'_>, id: &str, suite: u64, sha: &str) -> Result<String> {
    let envelope = json!({"collection_mode":"webhook","headers":{"x-github-event":"check_suite"},
        "payload":{"action":"completed","repository":{"full_name":"acme/app","html_url":"https://github.com/acme/app"},
            "check_suite":{"status":"completed","conclusion":"success","id":suite,"head_sha":sha,
                "pull_requests":[{"number":7,"head":{"sha":sha}}],"private":"private"}}});
    state.mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,source,parent_id,status,metadata,description,created_at,updated_at) \
        VALUES (?,'incoming_event','1001','github','hook','received',?,'',NOW(),NOW())",
        (id,Json(envelope))).await?;
    process(state, id).await?;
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

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn only_the_current_indexed_revision_can_resume_the_authorized_task_once() -> Result<()> {
    isolated(async |mysql| {
        seed(mysql).await?;
        let device = Device(AtomicUsize::new(0));
        let state = Scheduler{mysql,credential_key:"fixture",host:&device};
        assert_eq!(deliver(&state,"legacy",12,SHA).await?,"unresolved");
        let (path,):(String,) = mysql.fetch_one("SELECT path FROM loop_items WHERE id='legacy'",()).await?;
        assert_eq!(path,format!("pr-wait:a02125b04e1338e3cb06eeb13313df4101d7:{SHA}"));
        mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,parent_id,public_id,sort_order,metadata,description,created_at,updated_at) \
            VALUES ('pointer','change_request_index','1001','binding','a02125b04e1338e3cb06eeb13313df4101d7',1,JSON_OBJECT(),'',NOW(),NOW())",()).await?;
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
        assert_eq!(device.0.load(Ordering::SeqCst), 0);
        mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type='CloudProject' AND entity_type='user' AND entity_id='8' AND resource_id=1001",()).await?;
        mysql.execute("UPDATE loop_items SET status='received',path='',version=version+1 WHERE id='legacy' AND path=?", (path,)).await?;
        let (first,second) = tokio::join!(Box::pin(process(&state,"legacy")),Box::pin(deliver(&state,"second",12,SHA)));
        assert_eq!(first?,1);
        assert_eq!(second?,"processed");
        let (status,path):(String,String) = mysql.fetch_one("SELECT status,path FROM loop_items WHERE id='legacy'",()).await?;
        assert_eq!((status.as_str(),path.as_str()),("processed",""));
        assert_eq!(device.0.load(Ordering::SeqCst),1);
        let (count,):(i64,) = mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE resource_type='automation_run' AND status='succeeded' AND backend_task_id IS NULL",()).await?;
        assert_eq!(count,1);
        Ok(())
    }).await
}
