// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The manual path uses the same durable run and scheduler as scheduled dispatch.
use super::{
    AutomationGateway, scheduler,
    store::{self, COLUMNS, LIVE, Node, parse_iso_datetime},
};
use crate::{
    auth::SessionUser,
    board_snapshot::repository::{BoardSnapshotRepository, has_permission},
    http_compat::FastApiError,
    transaction_outcome::{self, Completion},
};
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction};
use brz_redis::RedisService;
use chrono::{NaiveDateTime, Utc};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};
use wegent_backend_persistence::transaction_view::TransactionView;
use wegent_project_coordination::loop_item_executions::REVOCATION_NOTE_PREFIX;
use wegent_project_notifications::IssueImRecipientResolver;

fn failed(e: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%e,"project automation operation failed");
    FastApiError::internal()
}
fn conflict(msg: &str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, msg)
}
fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}
fn stamp(v: &Value) -> Option<NaiveDateTime> {
    text(v).and_then(parse_iso_datetime)
}
fn missing_rule() -> FastApiError {
    FastApiError::not_found("Automation not found")
}
fn missing_run() -> FastApiError {
    FastApiError::not_found("Automation run not found")
}
async fn require(
    mysql: &impl Mysql,
    project: &str,
    user: i32,
    role: &str,
) -> Result<(), FastApiError> {
    let missing = || FastApiError::not_found("Cloud project not found");
    let id = project.parse::<i64>().map_err(|_| missing())?;
    let access = BoardSnapshotRepository::new(mysql)
        .require_cloud_project_role(id, user)
        .await
        .map_err(failed)?
        .ok_or_else(missing)?;
    if !has_permission(&access.role, role) {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    Ok(())
}

#[derive(Default)]
struct Recovery {
    repaired: bool,
    pending: BTreeMap<String, (i64, &'static str)>,
}

fn reassigned(note: &str) -> bool {
    note.strip_prefix(REVOCATION_NOTE_PREFIX) == Some("issue_assignment_changed")
}

#[derive(FromMysqlRow)]
struct Run {
    id: String,
    parent_id: String,
    cloud_project_id: String,
    status: String,
    source: Option<String>,
    description: Option<String>,
    metadata: Json<Value>,
    task_id: Option<String>,
    task_title: Option<String>,
    backend_task_id: Option<i64>,
    device_id: Option<String>,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
    completed_at: Option<NaiveDateTime>,
}
const FIELDS:&str="id,parent_id,cloud_project_id,status,source,description,task_id,task_title,backend_task_id,device_id,created_at,updated_at,completed_at,
JSON_OBJECT('trigger',metadata->'$.trigger','timezone',metadata->'$.timezone','scheduled_for',metadata->'$.scheduled_for',
'retry_execution_floor_id',metadata->'$.retry_execution_floor_id','first_started_at',metadata->'$.first_started_at','feedback_handoff_status',metadata->'$.feedback_handoff_status',
'event',JSON_OBJECT('type',metadata->'$.event.type','source',metadata->'$.event.source','subject_id',metadata->'$.event.subject_id',
'created_at',metadata->'$.event.payload.created_at')) AS metadata";
impl Run {
    fn view(&self, rule: &Value, recovery: &Recovery) -> Value {
        let meta = &self.metadata.0;
        let state = match self.status.as_str() {
            "cancelled" if self.description.as_deref().is_some_and(reassigned) => {
                Some("reassigned")
            }
            "failed" | "succeeded" | "cancelled" | "skipped" => None,
            _ => recovery
                .pending
                .get(&self.id)
                .filter(|(id, _)| *id > meta["retry_execution_floor_id"].as_i64().unwrap_or(0))
                .map(|(_, status)| *status),
        };
        let event = &meta["event"];
        let task = self.task_id.as_deref().filter(|s| !s.is_empty());
        let observed = event["type"] == "task.created"
            && event["source"] == "wework"
            && task.is_some()
            && text(&event["subject_id"]) == task;
        let created = observed.then(|| stamp(&event["created_at"])).flatten();
        let started = observed.then(|| stamp(&meta["first_started_at"])).flatten();
        let latency = created
            .zip(started)
            .filter(|(a, b)| b >= a)
            .map(|(a, b)| (b - a).num_milliseconds());
        let trigger = text(&rule["trigger_type"]);
        // Project store inserts both timestamps in database time. Queue
        // transitions subsequently write updated_at and completed_at in UTC.
        let created_at = store::utc_timestamp(self.created_at).and_utc();
        let updated_at = if self.updated_at == self.created_at {
            created_at
        } else {
            self.updated_at.and_utc()
        };
        json!({
            "id":self.id,"automationId":self.parent_id,"projectId":self.cloud_project_id,
            "trigger":text(&meta["trigger"]).or(self.source.as_deref().filter(|s|!s.is_empty())).unwrap_or("scheduled"),
            "status":self.status,"executionState":state,"timezone":text(&meta["timezone"]).or(text(&rule["timezone"])).unwrap_or("Asia/Shanghai"),
            "scheduledFor":stamp(&meta["scheduled_for"]).map(|d| d.and_utc()).unwrap_or(created_at),"expiresAt":null,
            "taskId":task,"taskTitle":self.task_title.as_deref().filter(|s|!s.is_empty()),
            "backendTaskId":self.backend_task_id.filter(|id|*id>0),"deviceId":self.device_id.as_deref().filter(|s|!s.is_empty()),
            "error":self.description.as_deref().filter(|s|self.status=="failed" && !s.is_empty()),
            "createdAt":created_at,"updatedAt":updated_at,
            "completedAt":self.completed_at.filter(|d|d.and_utc().timestamp()>1).map(|d|d.and_utc()),
            "issueCreatedAt":created.map(|v|v.and_utc()),"startedAt":started.map(|v|v.and_utc()),"startLatencyMs":latency,
            "feedbackHandoffStatus":observed.then_some(&meta["feedback_handoff_status"]),"retryable":self.status=="failed",
            "triggerType":trigger,"eventType":text(&event["type"]).or(text(&rule["event_type"])),
            "eventConfig":(trigger==Some("event")).then_some(&rule["event_config"])
        })
    }
}

async fn read_run(mysql: &MysqlService, rule: &Node, id: &str) -> Result<Value, FastApiError> {
    let row:Run=mysql.fetch_optional(format!("SELECT {FIELDS} FROM loop_items WHERE resource_type='automation_run' AND id=? AND parent_id=? AND cloud_project_id=? AND {LIVE}"),(id,rule.id.as_str(),rule.cloud_project_id.as_str())).await.map_err(failed)?.ok_or_else(missing_run)?;
    Ok(row.view(&rule.metadata.0, &Recovery::default()))
}

#[brz_http_server::get("/api/v1/cloud-projects/:project_id/automations/:automation_id/runs")]
async fn list_runs(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] issue_im_recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    project_id: &str,
    automation_id: &str,
    #[auth] user: SessionUser,
) -> Result<Vec<Value>, FastApiError> {
    require(mysql, project_id, user.id, "Viewer").await?;
    let (Json(rule),):(Json<Value>,)=mysql.fetch_optional(format!("SELECT COALESCE(metadata,JSON_OBJECT()) FROM loop_items WHERE id=? AND resource_type='automation_rule' AND cloud_project_id=? AND {LIVE}"),(automation_id,project_id)).await.map_err(failed)?.ok_or_else(missing_rule)?;
    let sql = format!(
        "SELECT * FROM (SELECT {FIELDS},sort_order,metadata->>'$.workflow_parent_run_id' AS workflow_parent FROM loop_items WHERE resource_type='automation_run' AND parent_id=? AND cloud_project_id=? AND {LIVE} ORDER BY created_at DESC,sort_order DESC,id DESC LIMIT 200) recent WHERE COALESCE(workflow_parent,'') IN ('','null') ORDER BY created_at DESC,sort_order DESC,id DESC LIMIT 100"
    );
    let mut rows: Vec<Run> = mysql
        .fetch_all(sql.clone(), (automation_id, project_id))
        .await
        .map_err(failed)?;
    let ids = rows
        .iter()
        .filter(|r| {
            !matches!(
                r.status.as_str(),
                "failed" | "succeeded" | "cancelled" | "skipped"
            )
        })
        .map(|r| r.id.as_str())
        .collect::<Vec<_>>();
    let recovery = repair(mysql, redis.as_ref(), issue_im_recipient.as_deref(), &ids).await?;
    if recovery.repaired {
        rows = mysql
            .fetch_all(sql, (automation_id, project_id))
            .await
            .map_err(failed)?;
    }
    Ok(rows.iter().map(|row| row.view(&rule, &recovery)).collect())
}

async fn lock_rule(
    tx: &mut impl MysqlTransaction,
    project: &str,
    id: &str,
) -> Result<Node, FastApiError> {
    tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='automation_rule' AND cloud_project_id=? AND id=? AND {LIVE} FOR UPDATE"),(project,id)).await.map_err(failed)?.ok_or_else(missing_rule)
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/automations/:automation_id/run")]
async fn run_now(
    #[inject(automation)] automation: &AutomationGateway,
    project_id: &str,
    automation_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let (rule,run)=transaction_outcome::run(&automation.queue.mysql,async |tx|{
        require(&TransactionView::new(tx,&automation.queue.mysql),project_id,user.id,"Developer").await?;
        let rule=lock_rule(tx,project_id,automation_id).await?;
        let meta=&rule.metadata.0;
        if needs_revision(meta){
            return Err(conflict("This rule needs a GitHub webhook with a confirmed PR revision. Retry the original failed run instead."))
        }
        if meta["trigger_type"]=="workflow"{return Err(conflict("Workflow automations can only run from a workflow stage"))}
        let values=store::new_run(&rule,"manual",Utc::now().naive_utc(),None);
        let id=store::insert(tx,"automation_run",values).await.map_err(failed)?;
        let run=store::locked(tx,"automation_run",&id).await.map_err(failed)?.ok_or_else(missing_run)?;
        Ok(Completion::Commit((rule,run)))
    },FastApiError::internal).await?;
    scheduler::dispatch_run(&automation.scheduler(), &rule, &run)
        .await
        .map_err(failed)?;
    read_run(&automation.queue.mysql, &rule, &run.id).await
}

use crate::background_jobs::robot;
use wegent_project_coordination::project_execution::{COLUMNS as EXECUTION_COLUMNS, Execution};

fn needs_revision(meta: &Value) -> bool {
    let event = text(&meta["event_type"]);
    event == Some("change_request.checks_completed")
        || (matches!(
            event,
            Some("change_request.checks_failed" | "change_request.merge_conflict")
        ) && meta["event_config"]["require_head_match"] == true)
}

async fn repair(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    ids: &[&str],
) -> Result<Recovery, FastApiError> {
    let mut recovery = Recovery::default();
    if ids.is_empty() {
        return Ok(recovery);
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let owner = robot::projection::projection_owner();
    let sql=format!("SELECT e.automation_run_id, e.id, e.status, e.sync_state, COALESCE(e.execution_note,'') FROM loop_item_executions e JOIN
      (SELECT MAX(id) AS last_id FROM loop_item_executions WHERE automation_run_id IN ({placeholders}) AND {owner}
       GROUP BY automation_run_id) latest ON latest.last_id=e.id WHERE e.status IN ('completed','failed','cancelled','cancel_requested') OR e.sync_state='stale'");
    let rows: Vec<(String, i64, String, String, String)> = mysql
        .fetch_all(sql, ids.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        .await
        .map_err(failed)?;
    let mut terminal = Vec::new();
    for (run, id, status, sync, note) in rows {
        let pending = match status.as_str() {
            "completed" | "failed" | "cancelled" => {
                terminal.push((run,));
                continue;
            }
            "cancel_requested" if reassigned(&note) => "reassigning",
            "cancel_requested" => "stopping",
            _ if sync == "stale" => "unconfirmed",
            _ => continue,
        };
        recovery.pending.insert(run, (id, pending));
    }
    recovery.repaired =
        robot::projection::repair_terminal(mysql, redis, issue_im_recipient, terminal)
            .await
            .map_err(failed)?
            > 0;
    Ok(recovery)
}

async fn authorized_run(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    project: &str,
    user: i32,
    id: &str,
) -> Result<(Node, bool), FastApiError> {
    require(mysql, project, user, "Developer").await?;
    let run = store::get(mysql, "automation_run", id)
        .await
        .map_err(failed)?
        .filter(|r| r.cloud_project_id == project)
        .ok_or_else(missing_run)?;
    let rule:Node=mysql.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='automation_rule' AND {LIVE}"),(run.parent_id,project)).await.map_err(failed)?.ok_or_else(missing_rule)?;
    let repaired = if matches!(
        run.status.as_str(),
        "failed" | "succeeded" | "cancelled" | "skipped"
    ) {
        false
    } else {
        repair(mysql, redis, issue_im_recipient, &[id])
            .await?
            .repaired
    };
    Ok((rule, repaired))
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/automation-runs/:run_id/cancel")]
async fn cancel_run(
    #[inject(task_mutations)] mutations: &wegent_task_mutations::TaskMutationsState,
    #[inject(issue_im_recipient)] recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(internal_chat)] internal_chat: &crate::config::InternalChatConfig,
    project_id: &str,
    run_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let (rule, repaired) = authorized_run(
        &mutations.views.mysql,
        mutations.views.redis.as_ref(),
        recipient.as_deref(),
        project_id,
        user.id,
        run_id,
    )
    .await?;
    if repaired {
        return read_run(&mutations.views.mysql, &rule, run_id).await;
    }
    let (execution,task)=transaction_outcome::run(&mutations.views.mysql,async |tx|{
        let run=store::locked(tx,"automation_run",run_id).await.map_err(failed)?.filter(|r|r.cloud_project_id==project_id && r.parent_id==rule.id).ok_or_else(missing_run)?;
        if !matches!(run.status.as_str(),"pending"|"queued"|"waiting_runtime"|"waiting_device"|"running"){return Err(conflict("Automation run cannot be cancelled"))}
        let execution:Option<Execution>=tx.fetch_optional(format!("SELECT {EXECUTION_COLUMNS} FROM loop_item_executions WHERE automation_run_id=? AND cloud_project_id=? AND status IN ('waiting_runtime','pending_approval','queued','claimed','running','cancel_requested') ORDER BY id DESC LIMIT 1"),(run_id,project_id)).await.map_err(failed)?;
        let task=(execution.is_none()&&run.backend_task_id>0).then_some((run.backend_task_id,run.created_by_user_id));
        if execution.is_none()&&task.is_none(){
            tx.execute("UPDATE loop_items SET status='cancelled',completed_at=UTC_TIMESTAMP(6),updated_at=UTC_TIMESTAMP(6),version=version+1 WHERE id=? AND resource_type='automation_run'",(run_id,)).await.map_err(failed)?;
        }
        Ok(Completion::Commit((execution,task)))
    },FastApiError::internal).await?;
    if let Some(row) = execution {
        let current = robot::cancel(
            &mutations.views.mysql,
            mutations.views.redis.as_ref(),
            recipient.as_deref(),
            &row,
            wegent_project_coordination::project_execution::stop_reason::RUN_CANCELLED,
        )
        .await
        .map_err(failed)?
        .unwrap_or(row);
        if current.status == "cancel_requested"
            && !robot::cancel_binding(
                &mutations.views.attachment_http,
                internal_chat,
                current.executor_owner_user_id,
                &current.execution_device_id,
                &current.runtime_device_id,
                &current.runtime_task_id,
            )
            .await
            .map_err(failed)?
        {
            return Err(FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                "Runtime did not accept cancellation",
            ));
        }
    } else if let Some((id, owner)) = task {
        wegent_task_mutations::cancel_task(mutations, owner, id)
            .await
            .map_err(|_| conflict("Managed automation execution could not be cancelled"))?;
    }
    read_run(&mutations.views.mysql, &rule, run_id).await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/automation-runs/:run_id/retry")]
async fn retry_run(
    #[inject(automation)] automation: &AutomationGateway,
    project_id: &str,
    run_id: &str,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let (authorized, _) = authorized_run(
        &automation.queue.mysql,
        automation.queue.redis.as_ref(),
        automation.queue.recipient.as_deref(),
        project_id,
        user.id,
        run_id,
    )
    .await?;
    let (rule,run,receipt)=transaction_outcome::run(&automation.queue.mysql,async |tx|{
        let rule=lock_rule(tx,project_id,&authorized.id).await?;
        let mut run=store::locked(tx,"automation_run",run_id).await.map_err(failed)?.filter(|r|r.cloud_project_id==project_id && r.parent_id==rule.id).ok_or_else(missing_run)?;
        if run.status!="failed"{return Err(conflict("Only a failed automation run can be retried"))}
        let (latest,active):(i64,i64)=tx.fetch_one("SELECT COALESCE(MAX(id),0),COALESCE(MAX(status IN ('waiting_runtime','pending_approval','queued','claimed','running','cancel_requested')),0) FROM loop_item_executions WHERE automation_run_id=?",(run_id,)).await.map_err(failed)?;
        if active!=0{return Err(conflict("Automation run already has an active execution"))}
        let receipt=requeue(tx,&rule,&run).await?;
        let mut meta=run.meta();
        if let Some(obj)=meta.as_object_mut(){obj.remove("activity_message_id");}
        meta["retry_count"]=json!(meta["retry_count"].as_i64().unwrap_or(0)+1);
        meta["retry_execution_floor_id"]=json!(latest);
        meta["last_retried_at"]=json!(store::iso(Utc::now().naive_utc()));
        meta["last_retried_by_user_id"]=json!(user.id);
        let reset=if receipt.is_none(){",backend_task_id=0,assignee_agent_id='',device_id=''"}else{""};
        tx.execute(format!("UPDATE loop_items SET status='pending',description='',completed_at=?,metadata=?,version=version+1,updated_at=UTC_TIMESTAMP(6){reset} WHERE id=? AND resource_type='automation_run'"),(store::UNSET,Json(meta),run_id)).await.map_err(failed)?;
        run=store::locked(tx,"automation_run",run_id).await.map_err(failed)?.ok_or_else(missing_run)?;
        Ok(Completion::Commit((rule,run,receipt)))
    },FastApiError::internal).await?;
    if let Some(id) = receipt {
        crate::cloud_projects::issue_creation::delivery::submit_event(
            &automation.events.sender,
            id,
        );
    } else {
        scheduler::dispatch_run(&automation.scheduler(), &rule, &run)
            .await
            .map_err(failed)?;
    }
    read_run(&automation.queue.mysql, &rule, run_id).await
}

async fn requeue(
    tx: &mut impl MysqlTransaction,
    rule: &Node,
    run: &Node,
) -> Result<Option<String>, FastApiError> {
    let meta = &run.metadata.0;
    let event = &meta["event"];
    let target = &meta["execution_target"];
    let invalid = || conflict("The original event or rule authorization is unavailable");
    let exact = needs_revision(&rule.metadata.0);
    let check = exact || (event["source"] == "github" && event.get("receipt_id").is_some());
    if !check && meta.get("feedback_handoff_status").is_none() {
        return Ok(None);
    }
    if rule.status != "enabled" {
        return Err(invalid());
    }
    let hook = text(&event["subscription_id"]).ok_or_else(invalid)?;
    let project = run.cloud_project_id.as_str();
    let (public,):(String,)=tx.fetch_optional("SELECT public_id FROM loop_items WHERE id=? AND resource_type='automation_run' AND public_id<>''",(run.id.as_str(),)).await.map_err(failed)?.ok_or_else(invalid)?;
    let (field, receipt) = if check {
        if !exact
            || event["source"] != "github"
            || event["rule_version"] != rule.version
            || target["binding_id"].is_null()
            || target["binding_version"].is_null()
        {
            return Err(invalid());
        }
        let id = text(&event["receipt_id"]).ok_or_else(invalid)?;
        let receipt:Node=tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='incoming_event' AND id=? AND cloud_project_id=? AND parent_id=? AND source='github' AND status='processed' AND {LIVE} FOR UPDATE"),(id,project,hook)).await.map_err(failed)?.ok_or_else(invalid)?;
        let stored = &receipt.metadata.0;
        if stored["collection_mode"] != "webhook"
            || !stored["payload"].is_object()
            || !stored["matched_runs"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| id == &run.id))
        {
            return Err(invalid());
        }
        ("check_retry", receipt)
    } else {
        let event_id =
            crate::cloud_projects::issue_creation::automation::public_id(hook, &run.task_id);
        if run.task_id.is_empty()
            || event["event_id"] != event_id
            || scheduler::event_run_public_id(&event_id, &rule.id) != public
            || meta["trigger"] != "event"
            || meta["task_origin"] != "existing_issue"
            || *target != json!({"kind":"existing_issue","task_id":run.task_id})
        {
            return Err(invalid());
        }
        let receipt:Node=tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='incoming_event' AND public_id=? AND cloud_project_id=? AND parent_id=? AND source='wework' AND status='processed' AND title='task.created' AND {LIVE}
            AND EXISTS (SELECT 1 FROM loop_items h WHERE h.id=? AND h.resource_type='incoming_hook' AND h.cloud_project_id=? AND h.status='active' AND h.source='wework' AND (h.deleted_at IS NULL OR h.deleted_at<='1970-01-01 00:00:01')) FOR UPDATE"),(event_id,project,hook,hook,project)).await.map_err(failed)?.ok_or_else(invalid)?;
        verify_feedback(&receipt, run, rule).ok_or_else(invalid)?;
        ("feedback_retry", receipt)
    };
    let mut payload = receipt.meta();
    payload["attempt_count"] = json!(0);
    payload[field] = json!({"rule_id":rule.id,"run_id":run.id,"version":run.version+1});
    tx.execute("UPDATE loop_items SET metadata=?,status='queued',storage_prefix=CONCAT('evt:due:0:id:',id),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND resource_type='incoming_event'",(Json(payload),receipt.id.as_str())).await.map_err(failed)?;
    Ok(Some(receipt.id))
}

fn verify_feedback(receipt: &Node, run: &Node, rule: &Node) -> Option<()> {
    let m = &receipt.metadata.0;
    let event = &run.metadata.0["event"];
    let events = m["normalized_events"].as_array()?;
    let [normalized] = events.as_slice() else {
        return None;
    };
    wegent_project_coordination::feedback_handoff::approved(
        &rule.metadata.0,
        rule.cloud_project_id.parse().ok()?,
        &rule.id,
        text(&m["feedback_handoff_revision"])?,
    )?;
    (m["collection_mode"] == "internal"
        && m["automation_id"] == rule.id
        && m["matched_runs"] == json!([run.id])
        && m["actor_user_id"] == event["actor_user_id"]
        && m["payload"]["id"] == run.task_id
        && m["payload"]["cloud_project_id"] == run.cloud_project_id
        && m["payload"] == event["payload"]
        && event["subject_id"] == run.task_id
        && event["source"] == "wework"
        && event["type"] == "task.created"
        && event["subject_type"] == "task"
        && normalized["event_type"] == "task.created"
        && normalized["subject"]["id"] == run.task_id
        && normalized["subject"]["type"] == "task")
        .then_some(())
}

#[test]
fn automation_run_routes_registered() {
    for (path, method) in [
        (
            "/api/v1/cloud-projects/:project_id/automations/:automation_id/run",
            32,
        ),
        (
            "/api/v1/cloud-projects/:project_id/automations/:automation_id/runs",
            2,
        ),
        (
            "/api/v1/cloud-projects/:project_id/automation-runs/:run_id/cancel",
            32,
        ),
        (
            "/api/v1/cloud-projects/:project_id/automation-runs/:run_id/retry",
            32,
        ),
    ] {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>(
            )
            .flat_map(|entry| (entry.0.routes)())
            .any(|r| r.path == path && r.methods & method != 0),
            "{path}"
        );
    }
}
