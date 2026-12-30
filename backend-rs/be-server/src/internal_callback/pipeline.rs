// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Post-commit execution of an automatic pipeline's committed next turn.
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;

use crate::http_compat::FastApiError;
use crate::responses::create::{
    marketplace, request,
    seam::{PipelineAcceptance, PreparedPipelineDispatch},
};
use crate::responses::dispatch::DispatchResources;
use crate::task_store::PipelineStageAdvance;

const PIPELINE_HANDOFF_PATH: &str = "/metadata/labels/pipelinePendingHandoff";

pub(super) use wegent_task_store::task_store_pipeline::pending_pipeline_child as pending_child;

pub(crate) use wegent_execution_completion::pipeline_recovery::execution_lease_key;

/// Resources can change between the receipt and handoff transactions. Settle
/// only an intent that still owns the most recent turn under the Task lock.
pub(super) async fn settle_unavailable_advance(
    pool: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    parent: i64,
) -> Result<Option<super::completion::CollaborationStatus>, FastApiError> {
    let tables = task_store
        .message_edit_tables(task_id)
        .await
        .map_err(dependency)?;
    let mysql = pool.route(crate::task_routing::ByTaskId(task_id as u64));
    let document: Option<(Json<Value>,)> = mysql
        .with_transaction(async |tx| {
            tx.fetch_optional(
                format!("SELECT json FROM {} WHERE id=?", tables.tasks),
                (task_id,),
            )
            .await
        })
        .await
        .map_err(dependency)?;
    let child = document.and_then(|(Json(task),)| pending_child(&task, parent));
    let settle = async || {
        mysql
            .with_transaction(async |tx| {
                wegent_execution_completion::persist::settle_unavailable_on(
                    tx,
                    &tables.tasks,
                    &tables.subtasks,
                    task_id,
                    parent,
                    child,
                )
                .await
            })
            .await
            .map_err(dependency)
    };
    let Some(child) = child else {
        return settle().await;
    };
    // A Chat Shell consumer can own the pair before its first accepted SSE
    // event. Fence settlement with the same lease as the streaming worker.
    let redis = optional_redis.ok_or_else(FastApiError::internal)?;
    super::completion::with_owned_lease(
        redis,
        &execution_lease_key(task_id, child),
        FastApiError::internal,
        Some(|| {
            Some(super::completion::CollaborationStatus {
                status: "RUNNING".into(),
                progress: Some(0),
                auto_advance: true,
            })
        }),
        |_| settle(),
    )
    .await
}

/// Source stage creation/notification failures still propagate, while the
/// asynchronous next-stage request-preparation/dispatch failure is contained.
pub(super) async fn dispatch_next(
    state: &Arc<DispatchResources>,
    advance: PipelineStageAdvance,
) -> Result<(), FastApiError> {
    if let Some(redis) = state.requests.redis.as_ref() {
        let key = super::completion::notification_key(
            advance.task_id,
            advance.pair.assistant_subtask_id,
            "pipeline-message",
        );
        super::socketio::publish_terminal_emit(
            redis,
            &key,
            "chat:message",
            &format!("task:{}", advance.task_id),
            user_message(&advance),
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, "pipeline user message emit failed");
            FastApiError::internal()
        })?;
    }
    match prepare_dispatch(state, &advance, None).await {
        Ok(job) => {
            claim_and_dispatch(
                &state.requests.mysql,
                state.requests.redis.as_ref(),
                &state.requests.task_store,
                &state.hooks.responses_dispatch,
                &advance,
                job,
            )
            .await
        }
        Err(error) if error.status().is_server_error() => Err(error),
        Err(error) => {
            tracing::error!(
                ?error,
                task_id = advance.task_id,
                "pipeline next-stage dispatch failed"
            );
            settle_unavailable_pair(
                &state.requests.mysql,
                state.requests.redis.as_ref(),
                &state.requests.task_store,
                &advance,
            )
            .await
        }
    }
}

async fn settle_unavailable_pair(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    advance: &PipelineStageAdvance,
) -> Result<(), FastApiError> {
    // A previous attempt may already have admitted this child.
    if let Some(parent) = wegent_task_store::pending_pipeline_parent(&advance.task_json)
        && let Some(status) =
            settle_unavailable_advance(mysql, optional_redis, task_store, advance.task_id, parent)
                .await?
        && status.status == "FAILED"
        && let Some(redis) = optional_redis
    {
        super::socketio::publish_emit_in_room(
            redis,
            "task:status",
            &format!("user:{}", advance.user_id),
            json!({"task_id": advance.task_id, "status":status.status, "progress":status.progress}),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    }
    Ok(())
}

pub(super) async fn prepare_dispatch(
    state: &Arc<DispatchResources>,
    advance: &PipelineStageAdvance,
    legacy_user_git_info: Option<&Value>,
) -> Result<PreparedPipelineDispatch, FastApiError> {
    let bot_ids = [advance.bot.id];
    let request_id = format!(
        "pipeline-{}-{}",
        advance.task_id, advance.pair.assistant_subtask_id
    );
    let marketplace_execution = if marketplace::bound_team_id(&advance.task_json)
        == Some(advance.team.id)
        && advance.task_json["metadata"]["labels"]["is_api_call"] == "true"
    {
        wegent_resource_library::marketplace_execution::by_id(
            &state.requests.mysql,
            advance.team.id,
        )
        .await
        .map_err(dependency)?
        .is_some_and(|team| marketplace::matches_reference(&advance.task_json, &team))
    } else {
        false
    };
    let mut execution = request::build_execution_request(
        &state.requests,
        &request::BuildExecutionRequestInput {
            user_id: advance.user_id,
            task_owner_user_id: advance.user_id,
            user_name: &advance.user_name,
            // The pipeline callback carries no `users.git_info` row of its own;
            // a legacy recovery supplies the committed turn's identity.
            user_git_info: legacy_user_git_info.unwrap_or(&Value::Null),
            // `pipeline_advance.py` loads the request `User` row and passes
            // `user=user` into `trigger_ai_response_unified`.
            user_preferences: Some(&advance.user_preferences),
            task_id: advance.task_id,
            assistant_subtask_id: advance.pair.assistant_subtask_id,
            user_subtask_id: advance.pair.user_subtask_id,
            team: &advance.team,
            bot: &advance.bot,
            bot_role: advance
                .member
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("worker"),
            team_member_prompt: advance.member.get("prompt").and_then(Value::as_str),
            bot_ids: &bot_ids,
            message: &advance.message,
            // No API reasoning selection on this job path.
            reasoning: None,
            enable_tools: true,
            enable_web_search: false,
            enable_deep_thinking: true,
            task_json: &advance.task_json,
            request_id: &request_id,
            message_id: advance.message_id + 1,
            is_group_chat: advance
                .task_json
                .pointer("/spec/is_group_chat")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            task_project_id: advance.project_id,
            executor_name: &advance.pair.executor.name,
            executor_namespace: &advance.pair.executor.namespace,
            executor_deleted: advance.pair.executor.deleted_at != 0,
            new_session: false,
            allow_new_session_fallback: false,
            knowledge_base_refs: &[],
            knowledge_base_names: &[],
            web_runtime_guidance: legacy_user_git_info.is_some()
                && advance.client_origin.as_deref() == Some("frontend"),
            subtask_bot_resolved: legacy_user_git_info.is_some(),
            attachment_ids: &[],
        },
        // The pipeline advance carries no request `{"type": "skill"}` settings.
        &[],
        None,
        marketplace_execution,
        None,
    )
    .await?;
    // Each stage gets a fresh request. Only an active, authorized Issue execution
    // may attach board tools to the new Bot's own credentials.
    let labels = &advance.task_json["metadata"]["labels"];
    if let Some(id) = labels["projectRobotExecutionId"]
        .as_str()
        .and_then(|id| id.parse().ok())
    {
        let allowed = crate::background_jobs::robot::managed::authorize_turn(
            state.requests.resource_lookup(),
            &state.requests.auth,
            advance.task_id,
            advance.user_id,
            id,
            &advance.task_json,
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, "pipeline Issue authorization failed");
            FastApiError::internal()
        })?;
        if !allowed {
            return Err(FastApiError::forbidden(
                "Issue execution is no longer authorized",
            ));
        }
        crate::background_jobs::project::managed::add_board_capabilities(&mut execution, labels)
            .map_err(|error| FastApiError::forbidden(error.to_string()))?;
    }
    execution.new_session |= advance
        .previous_bot_id
        .is_some_and(|id| id != advance.bot.id);
    let created_task = if legacy_user_git_info.is_some() {
        crate::socketio::chat_trigger::created_task(
            &execution,
            execution.is_group_chat,
            advance.project_id,
        )
    } else {
        None
    };
    PreparedPipelineDispatch::new(
        state,
        execution,
        if legacy_user_git_info.is_some() {
            None
        } else {
            advance
                .task_json
                .pointer("/spec/device_id")
                .and_then(Value::as_str)
        },
        created_task,
    )
}

async fn claim_and_dispatch(
    pool: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    responses_dispatch: &Arc<crate::responses::dispatch::ResponsesDispatch>,
    advance: &PipelineStageAdvance,
    job: PreparedPipelineDispatch,
) -> Result<(), FastApiError> {
    let permit = responses_dispatch.reserve().ok_or_else(|| {
        tracing::warn!(
            task_id = advance.task_id,
            subtask_id = advance.pair.assistant_subtask_id,
            "pipeline dispatch queue unavailable"
        );
        FastApiError::internal()
    })?;
    let tables = task_store
        .message_edit_tables(advance.task_id)
        .await
        .map_err(dependency)?;
    let mysql = pool.route(crate::task_routing::ByTaskId(advance.task_id as u64));
    enum Claim {
        Stale,
        Revoked,
        Eligible,
    }
    let claim = mysql.with_transaction(async |transaction| {
        let task: Option<MysqlRow> = transaction.fetch_optional(
            crate::task_store::task_for_update_first_statement(&tables.tasks), (advance.task_id,)).await?;
        let Some(Json(mut current)) = task.as_ref().filter(|row| super::completion::is_active_task(row)).and_then(|row| super::completion::task_column::<Json<Value>>(row, "json")) else { return Ok(Claim::Stale); };
        if current.pointer("/spec/currentStage") != advance.task_json.pointer("/spec/currentStage")
            || current.pointer(PIPELINE_HANDOFF_PATH) != advance.task_json.pointer(PIPELINE_HANDOFF_PATH)
        {
            return Ok(Claim::Stale);
        }
        if super::completion::dispatchable_task_status(&current).is_none() {
            if let Some(parent) = wegent_task_store::pending_pipeline_parent(&current) {
                wegent_task_store::retire_pipeline_handoff(
                    transaction, &tables.tasks, advance.task_id, &mut current, parent,
                ).await?;
            }
            return Ok(Claim::Stale);
        }
        if current.pointer("/spec/teamRef") != advance.task_json.pointer("/spec/teamRef") {
            return Ok(Claim::Revoked);
        }
        // Lock the live execution resources through claim commit so archival
        // and this dispatch have a definite order.
        let eligible: Option<i64> = transaction.fetch_optional(
            "SELECT t.id FROM kinds t JOIN kinds b ON b.user_id=t.user_id WHERE t.id=? AND t.user_id=? AND t.namespace=? AND t.name=? AND t.kind='Team' AND t.is_active=1 AND b.id=? AND b.namespace=? AND b.name=? AND b.kind='Bot' AND b.is_active=1 FOR SHARE",
            (advance.team.id, advance.team.user_id, advance.team.namespace.as_str(), advance.team.name.as_str(),
             advance.bot.id, advance.bot.namespace.as_str(), advance.bot.name.as_str()),
        ).await?;
        if eligible.is_none() { return Ok(Claim::Revoked); }
        let child: Option<i64> = transaction.fetch_optional(
            format!("SELECT id FROM {} WHERE id=? AND task_id=? AND status IN ('PENDING','RUNNING') FOR SHARE", tables.subtasks),
            (advance.pair.assistant_subtask_id, advance.task_id),
        ).await?;
        Ok(if child.is_some() { Claim::Eligible } else { Claim::Stale })
    }).await.map_err(dependency)?;
    match claim {
        Claim::Stale => return Ok(()),
        Claim::Revoked => {
            return settle_unavailable_pair(pool, optional_redis, task_store, advance).await;
        }
        Claim::Eligible => {}
    }
    let owner = job.submit(permit).await.map_err(|error| {
        tracing::warn!(%error, task_id = advance.task_id, "pipeline dispatch was not accepted");
        FastApiError::internal()
    })?;
    let executor_owns_execution = owner == PipelineAcceptance::ExecutorManager;
    let running = mysql
        .with_transaction(async |tx| {
            wegent_task_store::task_store_pipeline::record_accepted_pair(
                tx,
                &tables.tasks,
                &tables.subtasks,
                advance,
                executor_owns_execution,
            )
            .await
        })
        .await
        .map_err(dependency)?;
    if !running {
        return Ok(());
    }
    if let Some(redis) = optional_redis {
        let payload = json!({"task_id": advance.task_id,"status":"RUNNING","progress":0});
        for room in [
            format!("task:{}", advance.task_id),
            format!("user:{}", advance.user_id),
        ] {
            let key = super::completion::notification_key(
                advance.task_id,
                advance.pair.assistant_subtask_id,
                &format!("pipeline-running:{room}"),
            );
            super::socketio::publish_terminal_emit(
                redis,
                &key,
                "task:status",
                &room,
                payload.clone(),
            )
            .await
            .map_err(|error| {
                tracing::error!(%error, "pipeline task status emit failed");
                FastApiError::internal()
            })?;
        }
    }
    Ok(())
}

pub(super) fn user_message(advance: &PipelineStageAdvance) -> Value {
    json!({"subtask_id": advance.pair.user_subtask_id, "task_id": advance.task_id,
        "message_id": advance.message_id,"role":"user","content":advance.message,
        "sender":{"user_id":advance.user_id,"user_name":advance.user_name},
        "created_at":chrono::Local::now().naive_local().format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
        "attachment":null,"attachments":[],"contexts":[]})
}

fn dependency(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "pipeline advancement database failure");
    FastApiError::internal()
}
