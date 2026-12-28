// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve pending execution ownership while the Issue and execution are locked.
use super::*;
use crate::background_jobs::robot::QueueContext;
use crate::user_reader::UserByIdReader;
use crate::{
    auth::SessionUser,
    background_jobs::robot::{
        self,
        model::{COLUMNS, Execution},
        projection,
    },
};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService as Tx};
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{Completion, run};
use wegent_project_coordination::project_group_access::{
    authorized_definition_on, current_dispatch_id, member_id,
};

#[derive(serde::Deserialize)]
struct Decision {
    version: i64,
    reason: Option<String>,
}
fn failed(_: MysqlError) -> FastApiError {
    FastApiError::internal()
}
fn conflict(msg: &str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, msg)
}
fn forbidden() -> FastApiError {
    FastApiError::forbidden("Only the robot creator can approve or reject this run")
}

async fn require_creator(
    tx: &mut Tx,
    item: &Item,
    row: &Execution,
    actor: i32,
) -> Result<(), FastApiError> {
    let context = row.context();
    let changed = || conflict("Issue assignment has changed");
    if row.executor_owner_user_id != i64::from(actor) {
        return Err(forbidden());
    }
    if let Some(agent) = item
        .entity
        .assignee_agent_id
        .as_deref()
        .filter(|id| !id.is_empty())
    {
        if agent != row.agent_id || context["dispatch_kind"] == "collaboration_group" {
            return Err(changed());
        }
    } else {
        if context["dispatch_protocol_version"] != 2
            || context["dispatch_role"] != "manager"
            || context["dispatch_task_id"] != item.entity.id
            || context["manager_agent_id"] != row.agent_id
            || !current_dispatch_id(&item.metadata).is_some_and(|id| context["dispatch_id"] == id)
        {
            return Err(changed());
        }
        let group = &context["collaboration_group"];
        let current = authorized_definition_on(
            &mut &mut *tx,
            &row.cloud_project_id,
            &member_id(group),
            row.assigner_user_id,
        )
        .await
        .map_err(|_| changed())?;
        let leader = &current["leader"];
        if leader["kind"] != "agent"
            || leader["kind"] != group["leader"]["kind"]
            || member_id(leader) != member_id(&group["leader"])
            || (member_id(leader) != row.agent_id
                && wegent_project_coordination::project_group_access::resolve_agent_on(
                    &mut &mut *tx,
                    &row.cloud_project_id,
                    &member_id(leader),
                )
                .await
                .map_err(|_| changed())?
                .id != row.agent_id)
        {
            return Err(conflict("Collaboration group leader has changed"));
        }
    }
    let owner:Option<(i64,)>=tx.fetch_optional(format!("SELECT created_by_user_id FROM loop_items WHERE id=? AND resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {} FOR SHARE",store::LIVE),(row.agent_id.as_str(),row.cloud_project_id.as_str())).await.map_err(failed)?;
    if owner != Some((i64::from(actor),)) {
        return Err(forbidden());
    }
    Ok(())
}

fn needs_runtime(row: &Execution) -> bool {
    if row.assignment_pending() || row.routed() || row.team_id > 0 {
        return false;
    }
    let selection = row.selection();
    let context = row.context();
    let model_required = selection["executor_kind"] != "generic_robot"
        && selection["capability_mode"] != "follow_device";
    row.execution_device_id.is_empty()
        || (model_required && selection["model"].as_str().is_none_or(str::is_empty))
        || context
            .get("workspace_binding")
            .is_some_and(|v| !v.is_object())
}

async fn transition(
    tx: &mut Tx,
    mysql: &MysqlService,
    row: &Execution,
    actor: i32,
    reject: Option<&str>,
) -> Result<projection::Effects, FastApiError> {
    let now = chrono::Utc::now().naive_utc();
    if let Some(reason) = reject {
        let note = if reason.is_empty() {
            "Robot creator rejected the run"
        } else {
            reason
        };
        tx.execute("UPDATE loop_item_executions SET status='cancelled',approval_status='rejected',rejected_reason=?,execution_note=?,completed_at=?,observed_state='cancelled',observed_at=?,sync_state='in_sync',termination_reason='approval_rejected',version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(reason,note,now,now,row.id)).await.map_err(failed)?;
        return projection::terminal_on(tx, mysql, row, "cancelled", reason, note, now, true)
            .await
            .map_err(failed);
    }
    let (status, note) = if needs_runtime(row) {
        (
            "waiting_runtime",
            "Select a model or workspace before this execution can start",
        )
    } else {
        ("queued", "")
    };
    tx.execute("UPDATE loop_item_executions SET status=?,queued_at=IF(status='queued',?,queued_at),approval_status='approved',approved_by_user_id=?,approved_at=?,execution_note=?,version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(status,now,actor,now,note,row.id)).await.map_err(failed)?;
    let mut effects = projection::Effects::default();
    if let Some(notice) = projection::notify_on(tx, mysql, row, status, note)
        .await
        .map_err(failed)?
    {
        effects.notices.push(notice)
    }
    Ok(effects)
}

async fn decide(
    queue: &QueueContext,
    user_reader: &Arc<dyn UserByIdReader>,
    project: i64,
    id: &str,
    user: &UserRow,
    values: Decision,
    approve: bool,
) -> Result<LoopItemResponse, FastApiError> {
    if values.version < 1
        || values
            .reason
            .as_ref()
            .is_some_and(|v| v.chars().count() > 2000)
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid approval",
        ));
    }
    let actor = user.id;
    let (latest,access,row,effects,recipients)=run(&queue.mysql,async |tx|{
        let mut item=repository::item_on(&mut &mut *tx,id,true).await.map_err(failed)?.filter(|r|r.entity.cloud_project_id==project.to_string()).ok_or_else(||FastApiError::not_found("TODO not found"))?;
        let access=repository::require_access(&mut &mut *tx,&item,actor,None).await.map_err(HttpError::into_fastapi)?;
        if access.invited_only{return Err(forbidden())}
        let row:Execution=tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_item_executions WHERE loop_item_id=? AND cloud_project_id=? AND status IN ('waiting_runtime','pending_approval','queued','claimed','running','cancel_requested') ORDER BY id DESC LIMIT 1 FOR UPDATE"),(id,project.to_string())).await.map_err(failed)?.ok_or_else(||conflict("Task is not assigned to a robot"))?;
        require_creator(tx,&item,&row,actor).await?;
        if item.entity.version!=values.version{return Err(conflict("TODO changed"))}
        if row.status!="pending_approval"{return Err(conflict("Run is not waiting for robot approval"))}
        let reason=(!approve).then_some(values.reason.as_deref().unwrap_or(""));
        let effects=transition(tx,&queue.mysql,&row,actor,reason).await?;
        if !approve {
            item=repository::item_on(&mut &mut *tx,id,true).await.map_err(failed)?.ok_or_else(||FastApiError::not_found("TODO not found"))?;
        }
        repository::advance_revision(&mut item.metadata,actor);
        let changed=tx.execute("UPDATE loop_items SET metadata=?,version=version+1,updated_at=NOW() WHERE resource_type='task' AND id=? AND version=?",(Json(item.metadata),id,item.entity.version)).await.map_err(failed)?;
        if changed.rows_affected!=1{return Err(conflict("TODO changed"))}
        let latest=refresh_on(&mut &mut *tx,id).await.map_err(failed)?;
        let recipients=change_recipients_for_item_on(&mut &mut *tx,id,project.to_string(),latest.version,i64::from(latest.created_by_user_id.unwrap_or_default()),i64::from(actor)).await.map_err(failed)?;
        Ok(Completion::Commit((latest,access,row,effects,recipients)))
    },FastApiError::internal).await?;
    queue_item_changes(
        queue.redis.clone(),
        id,
        recipients,
        if approve {
            "execution_approved"
        } else {
            "execution_rejected"
        },
    );
    projection::publish(
        &queue.mysql,
        queue.redis.as_ref(),
        queue.recipient.as_deref(),
        effects,
    )
    .await
    .map_err(|_| FastApiError::internal())?;
    push::robot_creator(
        queue.redis.as_ref(),
        queue.socketio_redis.as_ref(),
        &row.cloud_project_id,
        i64::from(actor),
        &row.agent_id,
    )
    .await;
    if approve && !needs_runtime(&row) {
        robot::wake_after_enqueue(queue, row.id).await
    }
    project_response(&queue.mysql, user_reader, &latest, user, &access).await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/loop-items/:item_id/approve")]
async fn approve_cloud_projects(
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    project_id: i64,
    item_id: &str,
    #[auth] user: SessionUser,
    body: Decision,
) -> Result<LoopItemResponse, FastApiError> {
    decide(queue, user_reader, project_id, item_id, &user.0, body, true).await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/loop-items/:item_id/reject")]
async fn reject_cloud_projects(
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    project_id: i64,
    item_id: &str,
    #[auth] user: SessionUser,
    body: Decision,
) -> Result<LoopItemResponse, FastApiError> {
    decide(
        queue,
        user_reader,
        project_id,
        item_id,
        &user.0,
        body,
        false,
    )
    .await
}

#[brz_http_server::post("/api/v1/projects/:project_id/loop-items/:item_id/approve")]
async fn approve_projects(
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    project_id: i64,
    item_id: &str,
    #[auth] user: SessionUser,
    body: Decision,
) -> Result<LoopItemResponse, FastApiError> {
    decide(queue, user_reader, project_id, item_id, &user.0, body, true).await
}

#[brz_http_server::post("/api/v1/projects/:project_id/loop-items/:item_id/reject")]
async fn reject_projects(
    #[inject(execution_queue)] queue: &QueueContext,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    project_id: i64,
    item_id: &str,
    #[auth] user: SessionUser,
    body: Decision,
) -> Result<LoopItemResponse, FastApiError> {
    decide(
        queue,
        user_reader,
        project_id,
        item_id,
        &user.0,
        body,
        false,
    )
    .await
}
#[test]
fn approval_routes_registered() {
    for path in [
        "/api/v1/cloud-projects/:project_id/loop-items/:item_id/approve",
        "/api/v1/cloud-projects/:project_id/loop-items/:item_id/reject",
        "/api/v1/projects/:project_id/loop-items/:item_id/approve",
        "/api/v1/projects/:project_id/loop-items/:item_id/reject",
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
