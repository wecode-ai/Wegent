// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Owner write-back and project stops share the worker's state transitions.
use super::{
    authority,
    model::{COLUMNS, Execution, unset},
    projection, state, wake,
};
use crate::background_jobs::robot::QueueContext;
use crate::config::InternalChatConfig;
use crate::permissions::{EntityResolvers, ResourceLookup};
use crate::{
    auth::SessionUser,
    board_snapshot::repository::{BoardSnapshotRepository, has_permission},
    http_compat::FastApiError,
    socketio::{device_pull::workday, device_pull_claim},
    transaction_outcome::{self, Completion},
};
use brz_http_server::StatusCode;
use brz_mysql::{MysqlService, MysqlTransaction};
use brz_redis::RedisService;
use chrono::Utc;
use serde_json::Value;
use std::sync::Arc;
use wegent_project_coordination::{
    loop_item_executions::{REVOCATION_NOTE_PREFIX, execution_response},
    project_store,
};
use wegent_project_notifications::IssueImRecipientResolver;
use wegent_runtime_execution::runtime_projection::open_accepted_activity;

#[derive(PartialEq, Clone, Copy)]
enum Action {
    Heartbeat,
    Intent,
    Unknown,
    Accepted,
    Failed,
    Cancel,
    Stop,
}
#[derive(serde::Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Report {
    #[serde(alias = "runtime_device_id")]
    runtime_device_id: Option<String>,
    #[serde(alias = "runtime_task_id")]
    runtime_task_id: Option<String>,
    #[serde(alias = "lease_seconds")]
    lease_seconds: Option<i64>,
    error: Option<String>,
    note: Option<String>,
    prompt: Option<String>,
}
impl Report {
    fn validate(&self, action: Action) -> Result<(), FastApiError> {
        let required = matches!(action, Action::Intent | Action::Accepted | Action::Unknown);
        let valid = |s: &Option<String>, max: usize, needed: bool| {
            s.as_ref().map_or(!needed, |v| {
                (!needed || !v.is_empty()) && v.chars().count() <= max
            })
        };
        if !valid(&self.runtime_device_id, 255, required)
            || !valid(&self.runtime_task_id, 255, required)
            || !valid(
                &self.error,
                2000,
                matches!(action, Action::Failed | Action::Unknown),
            )
            || !valid(&self.note, 2000, false)
            || !valid(&self.prompt, 100000, false)
            || !matches!(self.lease_seconds.unwrap_or(300), 60..=3600)
        {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid execution report",
            ));
        }
        Ok(())
    }
    fn matches(&self, row: &Execution) -> bool {
        let intent = row.intent();
        let expected = intent["origin_context"]["comment_continue_task_id"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("codex-queue-{}", row.id));
        self.runtime_task_id
            .as_deref()
            .is_none_or(|v| v.is_empty() || v == expected)
            && self.runtime_device_id.as_deref().is_none_or(|v| {
                v.is_empty() || row.runtime_device_id.is_empty() || row.runtime_device_id == v
            })
    }
}
fn unavailable(e: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%e,"execution report failed");
    FastApiError::internal()
}
fn missing() -> FastApiError {
    FastApiError::not_found("Execution not found")
}

async fn authorized_execution(
    mysql: &MysqlService,
    project: i64,
    id: i64,
    user: i32,
    action: Action,
    input: &Report,
) -> Result<Execution, FastApiError> {
    input.validate(action)?;
    if action == Action::Stop {
        let access = BoardSnapshotRepository::new(mysql)
            .require_cloud_project_role(project, user)
            .await
            .map_err(unavailable)?
            .ok_or_else(|| FastApiError::not_found("Cloud project not found"))?;
        if !has_permission(&access.role, "Developer") {
            return Err(FastApiError::forbidden("Insufficient permission"));
        }
    }
    let row: Execution = mysql
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND cloud_project_id=?"),
            (id, project.to_string()),
        )
        .await
        .map_err(unavailable)?
        .ok_or_else(missing)?;
    if action != Action::Stop && row.executor_owner_user_id != i64::from(user) {
        return Err(FastApiError::forbidden(
            "Only the execution owner can report this run",
        ));
    }
    Ok(row)
}

async fn request_cancellation(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    recipient: Option<&dyn IssueImRecipientResolver>,
    http: &brz_http::Client,
    chat: &InternalChatConfig,
    row: Execution,
    mut note: String,
) -> Result<(), FastApiError> {
    if note.starts_with(REVOCATION_NOTE_PREFIX) {
        note = format!("User cancellation: {note}")
    }
    let current = state::cancel(mysql, redis, recipient, &row, &note)
        .await
        .map_err(unavailable)?
        .unwrap_or(row);
    if current.status == "cancel_requested" {
        notify_cancel(mysql, http, chat, current);
    }
    Ok(())
}

async fn heartbeat(
    mysql: &MysqlService,
    row: &Execution,
    input: &Report,
) -> Result<bool, FastApiError> {
    if !matches!(
        row.status.as_str(),
        "claimed" | "cancel_requested" | "running"
    ) || !input.matches(row)
    {
        return Ok(false);
    }
    let device = input.runtime_device_id.as_deref().unwrap_or("");
    let task = input.runtime_task_id.as_deref().unwrap_or("");
    let result=mysql.execute("UPDATE loop_item_executions SET heartbeat_at=UTC_TIMESTAMP(6),lease_expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(6)),
        runtime_device_id=COALESCE(NULLIF(?,''),runtime_device_id),runtime_task_id=COALESCE(NULLIF(?,''),runtime_task_id)
        WHERE id=? AND version=? AND status IN ('claimed','running','cancel_requested') AND (?='' OR COALESCE(runtime_device_id,'') IN ('',?))",
        (input.lease_seconds.unwrap_or(300),device,task,row.id,row.version,device,device)).await.map_err(unavailable)?;
    Ok(result.rows_affected == 1)
}

async fn preflight(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: &Execution,
    input: &Report,
) -> Result<(), FastApiError> {
    if row.status != "claimed"
        || !unset(row.start_requested_at)
        || row.observed_state.as_deref() != Some("unconfirmed")
    {
        return Ok(());
    }
    let detail = input.error.as_deref().unwrap_or_default();
    let note = input
        .note
        .as_deref()
        .filter(|v| !v.is_empty())
        .unwrap_or("runtime_preflight_failed");
    let effects=mysql.with_transaction(async |tx|{
        wegent_runtime_execution::runtime_projection::lifecycle::lock_issue_version(tx,Some(&row.loop_item_id)).await?;
        let now=Utc::now().naive_utc();
        let result=tx.execute("UPDATE loop_item_executions SET status='failed',completed_at=?,lease_expires_at='1970-01-01 00:00:01',observed_state='failed',observed_at=?,sync_state='in_sync',termination_reason='runtime_failed',error_message=?,execution_note=?,version=version+1,updated_at=UTC_TIMESTAMP(6)
            WHERE id=? AND version=? AND status='claimed' AND observed_state='unconfirmed' AND (start_requested_at IS NULL OR start_requested_at<='1970-01-01 00:00:01')",(now,now,detail,note,row.id,row.version)).await?;
        if result.rows_affected==0{return Ok(projection::Effects::default())}
        projection::terminal_on(tx,mysql,row,"failed",detail,note,now,true).await
    }).await.map_err(unavailable)?;
    projection::publish(mysql, redis, issue_im_recipient, effects)
        .await
        .map_err(unavailable)
}

async fn start(
    lookup: ResourceLookup<'_>,
    socketio_redis: Option<&RedisService>,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    row: &Execution,
    input: &Report,
    action: Action,
) -> Result<bool, FastApiError> {
    if row.status != "claimed" || !input.matches(row) {
        return Ok(false);
    }
    if action == Action::Intent
        && (!unset(row.start_requested_at)
            || !workday::eligible(lookup.mysql, lookup.redis, issue_im_recipient, row)
                .await
                .map_err(unavailable)?)
    {
        return Ok(false);
    }
    let outcome=transaction_outcome::run(lookup.mysql,async |tx|{
        let issue=project_store::locked(tx,"task",&row.loop_item_id).await.map_err(unavailable)?.ok_or_else(missing)?;
        let current:Execution=tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? FOR UPDATE"),(row.id,)).await.map_err(unavailable)?.ok_or_else(missing)?;
        if current.status!="claimed"||current.version!=row.version||current.executor_owner_user_id!=row.executor_owner_user_id||current.cloud_project_id!=row.cloud_project_id||!input.matches(&current){
            return Ok(Completion::Rollback(None))
        }
        if !authority::authorized_on(lookup, tx, &current, &issue).await.map_err(unavailable)?{
            return Ok(Completion::Rollback(Some((false,None))))
        }
        let now=Utc::now().naive_utc();
        if action==Action::Intent{
            if !unset(current.start_requested_at)||!workday::check_on(&mut &mut *tx,&current,now).await.map_err(unavailable)?.map_err(unavailable)?{return Ok(Completion::Rollback(None))}
            tx.execute("UPDATE loop_item_executions SET start_requested_at=?,heartbeat_at=?,lease_expires_at=TIMESTAMPADD(SECOND,300,?),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(now,now,now,row.id)).await.map_err(unavailable)?;
            device_pull_claim::bind_requested(tx,&issue,&current).await.map_err(unavailable)?;
            return Ok(Completion::Commit(Some((true,None))))
        }
        tx.execute("UPDATE loop_item_executions SET runtime_device_id=?,runtime_task_id=?,start_requested_at=IF(start_requested_at IS NULL OR start_requested_at<='1970-01-01 00:00:01',?,start_requested_at),observed_state='accepted',sync_state='in_sync',error_message='',termination_reason='',observed_at=?,heartbeat_at=?,lease_expires_at=TIMESTAMPADD(SECOND,300,?),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (input.runtime_device_id.as_deref(),input.runtime_task_id.as_deref(),now,now,now,now,row.id)).await.map_err(unavailable)?;
        let view=open_accepted_activity(tx,row.id,false).await.map_err(unavailable)?;
        Ok(Completion::Commit(Some((true,view))))
    },FastApiError::internal).await?;
    let Some((authorized, view)) = outcome else {
        return Ok(false);
    };
    if !authorized {
        authority::revoke(lookup.mysql, lookup.redis, issue_im_recipient, row)
            .await
            .map_err(unavailable)?;
        return Ok(false);
    }
    if let Some(view) = view {
        crate::project_activity_comments::publish_created_message(
            socketio_redis.or(lookup.redis),
            &view,
        )
        .await
    }
    Ok(true)
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/executions/:execution_id/heartbeat")]
async fn heartbeat_execution(
    #[inject(mysql)] mysql: &MysqlService,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: Report,
) -> Result<Value, FastApiError> {
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Heartbeat,
        &body,
    )
    .await?;
    if !heartbeat(mysql, &row, &body).await? {
        return Ok(Value::Null);
    }
    execution_response(mysql, project_id, execution_id, user.id).await
}

#[brz_http_server::post(
    "/api/v1/cloud-projects/:project_id/executions/:execution_id/start-requested"
)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn start_requested_execution(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(resolvers)] entity_resolvers: &EntityResolvers,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: Report,
) -> Result<Value, FastApiError> {
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Intent,
        &body,
    )
    .await?;
    let lookup = ResourceLookup {
        mysql,
        redis: redis.as_ref(),
        entity_resolvers,
    };
    if !start(
        lookup,
        socketio_redis.as_ref(),
        recipient.as_deref(),
        &row,
        &body,
        Action::Intent,
    )
    .await?
    {
        return Ok(Value::Null);
    }
    execution_response(mysql, project_id, execution_id, user.id).await
}

#[brz_http_server::post(
    "/api/v1/cloud-projects/:project_id/executions/:execution_id/dispatch-unknown"
)]
async fn dispatch_unknown_execution(
    #[inject(mysql)] mysql: &MysqlService,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: Report,
) -> Result<Value, FastApiError> {
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Unknown,
        &body,
    )
    .await?;
    if row.status == "claimed"
        && !unset(row.start_requested_at)
        && body.runtime_task_id.as_deref() == Some(&row.runtime_task_id)
        && body.runtime_device_id.as_deref() == Some(&row.runtime_device_id)
    {
        mysql.execute("UPDATE loop_item_executions SET sync_state='stale',error_message=?,termination_reason='start_confirmation_timeout',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND version=? AND status='claimed' AND runtime_device_id=? AND runtime_task_id=?",(body.error,execution_id,row.version,row.runtime_device_id,row.runtime_task_id)).await.map_err(unavailable)?;
    }
    execution_response(mysql, project_id, execution_id, user.id).await
}

#[brz_http_server::post(
    "/api/v1/cloud-projects/:project_id/executions/:execution_id/runtime-start"
)]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn runtime_start_execution(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(resolvers)] entity_resolvers: &EntityResolvers,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: Report,
) -> Result<Value, FastApiError> {
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Accepted,
        &body,
    )
    .await?;
    let lookup = ResourceLookup {
        mysql,
        redis: redis.as_ref(),
        entity_resolvers,
    };
    if !start(
        lookup,
        socketio_redis.as_ref(),
        recipient.as_deref(),
        &row,
        &body,
        Action::Accepted,
    )
    .await?
    {
        return Ok(Value::Null);
    }
    execution_response(mysql, project_id, execution_id, user.id).await
}

#[brz_http_server::post(
    "/api/v1/cloud-projects/:project_id/executions/:execution_id/dispatch-failed"
)]
async fn dispatch_failed_execution(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: Report,
) -> Result<Value, FastApiError> {
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Failed,
        &body,
    )
    .await?;
    preflight(mysql, redis.as_ref(), recipient.as_deref(), &row, &body).await?;
    execution_response(mysql, project_id, execution_id, user.id).await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/executions/:execution_id/cancel")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn cancel_execution(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(attachment_http)] http: &brz_http::Client,
    #[inject(internal_chat)] chat: &InternalChatConfig,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: Report,
) -> Result<Value, FastApiError> {
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Cancel,
        &body,
    )
    .await?;
    request_cancellation(
        mysql,
        redis.as_ref(),
        recipient.as_deref(),
        http,
        chat,
        row,
        body.note.unwrap_or_default(),
    )
    .await?;
    execution_response(mysql, project_id, execution_id, user.id).await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/executions/:execution_id/stop")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn stop_execution(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(issue_im_recipient)] recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(attachment_http)] http: &brz_http::Client,
    #[inject(internal_chat)] chat: &InternalChatConfig,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    let body = Report::default();
    let row = authorized_execution(
        mysql,
        project_id,
        execution_id,
        user.id,
        Action::Stop,
        &body,
    )
    .await?;
    request_cancellation(
        mysql,
        redis.as_ref(),
        recipient.as_deref(),
        http,
        chat,
        row,
        wegent_project_coordination::project_execution::stop_reason::STOPPED.into(),
    )
    .await?;
    execution_response(mysql, project_id, execution_id, user.id).await
}
#[test]
fn execution_report_routes_registered() {
    for path in [
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/heartbeat",
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/start-requested",
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/dispatch-unknown",
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/runtime-start",
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/dispatch-failed",
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/cancel",
        "/api/v1/cloud-projects/:project_id/executions/:execution_id/stop",
    ] {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>(
            )
            .flat_map(|entry| (entry.0.routes)())
            .any(|r| r.path == path && r.methods & 32 != 0),
            "{path}"
        );
    }
}

// Durable cancellation is also picked up by the periodic worker when saturated.
fn notify_cancel(
    mysql: &MysqlService,
    http: &brz_http::Client,
    chat: &InternalChatConfig,
    row: Execution,
) {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    if let Ok(permit) = SLOTS.try_acquire() {
        let mysql = mysql.clone();
        let http = http.clone();
        let chat = chat.clone();
        tokio::spawn(async move {
            let _permit = permit;
            wake::cancels(&mysql, &http, &chat, &[row], "execution_report").await;
        });
    }
}

#[derive(serde::Deserialize)]
struct SelectRuntime {
    #[serde(alias = "runtimeProfileId")]
    runtime_profile_id: String,
    version: i64,
}

#[brz_http_server::put("/api/v1/cloud-projects/:project_id/executions/:execution_id/runtime")]
async fn select_execution_runtime(
    #[inject(execution_queue)] queue: &QueueContext,
    project_id: i64,
    execution_id: i64,
    #[auth] user: SessionUser,
    body: SelectRuntime,
) -> Result<Value, FastApiError> {
    let mysql = &queue.mysql;
    use crate::background_jobs::project::{profile, queue};
    use serde_json::json;
    let invalid = |reason: &str| FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, reason);
    if body.runtime_profile_id.is_empty()
        || body.runtime_profile_id.chars().count() > 64
        || body.version < 1
    {
        return Err(invalid("Invalid runtime selection"));
    }
    let project = project_id.to_string();
    let access = BoardSnapshotRepository::new(mysql)
        .require_cloud_project_role(project_id, user.id)
        .await
        .map_err(unavailable)?
        .ok_or_else(|| FastApiError::not_found("Cloud project not found"))?;
    if !has_permission(&access.role, "Viewer") {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let row: Execution = mysql
        .fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND cloud_project_id=?"),
            (execution_id, project.as_str()),
        )
        .await
        .map_err(unavailable)?
        .ok_or_else(missing)?;
    if row.executor_owner_user_id != i64::from(user.id) {
        return Err(FastApiError::forbidden(
            "Only the Runtime owner can configure this execution",
        ));
    }
    if row.routed() {
        return Err(invalid(
            "This execution uses agent runner policies; update the execution selection instead of a legacy Runtime profile",
        ));
    }
    if row.version != body.version {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Execution changed",
        ));
    }
    if !matches!(row.status.as_str(), "waiting_runtime" | "queued") {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Runtime can only be selected before execution starts",
        ));
    }
    let runtime:project_store::Node=mysql.fetch_optional(format!("SELECT {} FROM loop_items WHERE id=? AND user_id=? AND resource_type='runtime_profile' AND {}",project_store::COLUMNS,project_store::LIVE),(body.runtime_profile_id.as_str(),user.id)).await.map_err(unavailable)?.ok_or_else(||FastApiError::not_found("Runtime profile not found"))?;
    if runtime.status != "active" {
        return Err(invalid("Runtime profile is not active"));
    }
    let meta = &runtime.metadata.0;
    let model = meta["model"]
        .as_str()
        .filter(|m| !m.is_empty())
        .ok_or_else(|| invalid("Runtime profile has no model"))?;
    let environment = meta["execution_environment"].as_str().unwrap_or("local");
    let mut selection = row.selection();
    selection["runtime_profile_id"] = json!(runtime.id);
    selection["runtime_profile_version"] = json!(runtime.version);
    selection["runtime_source"] = json!("selected");
    selection["model"] = json!(model);
    selection["model_type"] = meta["model_type"].clone();
    selection["model_options"] = meta
        .get("model_options")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    selection["workspace_policy"] = json!(meta["workspace_policy"].as_str().unwrap_or("project"));
    let mut input = profile::Admission {
        owner: row.executor_owner_user_id,
        assigner: row.assigner_user_id,
        agent_id: row.agent_id.clone(),
        team_id: row.team_id,
        environment: environment.to_owned(),
        device_id: runtime.device_id.clone(),
        context: row.context(),
        runtime_selection: selection,
        config: runtime.meta(),
        requires_approval: row.approval_status == "pending",
        waiting_runtime: false,
    };
    let issue = project_store::get(mysql, "task", &row.loop_item_id)
        .await
        .map_err(unavailable)?
        .filter(|i| i.cloud_project_id == project)
        .ok_or_else(missing)?;
    let mut payload = queue::execution_intent(&input.runtime_selection, &input.context);
    let request = profile::build(mysql, &issue, row.id, &input)
        .await
        .map_err(|e| invalid(&e.to_string()))?;
    queue::validate_non_secret_plugins(&request["projectPlugins"])
        .map_err(|e| invalid(&e.to_string()))?;
    wegent_project_coordination::project_execution::dispatch::store_profile(&mut payload, &request);
    let encoded = wegent_project_coordination::project_execution::dispatch::encode(&payload)
        .map_err(unavailable)?;
    let status = if input.requires_approval {
        "pending_approval"
    } else {
        "queued"
    };
    transaction_outcome::run(mysql,async |tx|{
        let changed=||FastApiError::detail(StatusCode::CONFLICT,"Execution changed");
        let current=project_store::locked(tx,"task",&issue.id).await.map_err(unavailable)?.filter(|r|r.version==issue.version && r.cloud_project_id==project).ok_or_else(changed)?;
        let active:Option<(String,)>=tx.fetch_optional(format!("SELECT id FROM loop_items WHERE id=? AND resource_type='runtime_profile' AND user_id=? AND status='active' AND version=? AND {} FOR SHARE",project_store::LIVE),(runtime.id.as_str(),user.id,runtime.version)).await.map_err(unavailable)?;
        active.ok_or_else(changed)?;
        wegent_device_identity::runtime_target::validate(tx,user.id,environment,&runtime.device_id,meta).await.map_err(unavailable)?.map_err(|v|invalid(&v))?;
        queue::prepare_on(&mut &mut *tx,&current,&mut input).await.map_err(|_|FastApiError::forbidden("Execution authorization is revoked or unavailable"))?;
        let result=tx.execute("UPDATE loop_item_executions SET execution_payload=?,execution_environment=?,execution_device_id=?,status=?,execution_note='',queued_at=UTC_TIMESTAMP(6),version=version+1,updated_at=UTC_TIMESTAMP(6)
            WHERE id=? AND version=? AND executor_owner_user_id=? AND cloud_project_id=? AND status IN ('waiting_runtime','queued')",(encoded,environment,runtime.device_id.as_str(),status,row.id,row.version,user.id,project.as_str())).await.map_err(unavailable)?;
        if result.rows_affected!=1{return Err(changed())}
        Ok(Completion::Commit(()))
    },FastApiError::internal).await?;
    if status == "queued" {
        super::wake_after_enqueue(queue, row.id).await
    }
    execution_response(mysql, project_id, row.id, user.id).await
}
