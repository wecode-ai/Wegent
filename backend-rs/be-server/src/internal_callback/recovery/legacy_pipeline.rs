// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared reservations and recovery of child pairs committed by the Python pipeline owner.

use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime};

use brz_redis::RedisService;

use serde_json::json;
use tokio::sync::OnceCell;
use tokio::task::JoinSet;
use wegent_chat_history::chat_repository::{ChatHistoryRepository, SubtaskRow};
use wegent_execution_completion::pipeline_recovery::{
    self, CheckResult, MAX_RECOVERIES, Reservation,
};
use wegent_task_store::legacy_pipeline_recovery::{
    Acceptance, HandoffKey, Verification, acknowledge_prepared_on, claim_prepared_on,
    retire_missing_on, verify_on,
};
use wegent_task_store::task_store_pipeline::{PipelineStageAdvance, load_legacy_prepared_on};

use crate::responses::create::{contexts, memory_context, seam::PipelineAcceptance};
use crate::responses::dispatch::DispatchJob;
use crate::responses::dispatch::DispatchResources;

use super::super::{pipeline, socketio};

pub(super) fn start(app: &Arc<DispatchResources>) {
    use tokio::spawn;

    spawn(run(Arc::downgrade(app)));
}

async fn watchdog(cache: &RedisService) -> CheckResult<RedisService> {
    let Some(url) = crate::config::optional_env_or_dotenv("CELERY_BROKER_URL") else {
        return Ok(cache.clone());
    };
    let config = crate::config::RedisConfig::from_urls(&url, None)?;
    Ok(crate::startup::redis::shared(&config).await?)
}

async fn run(app: Weak<DispatchResources>) {
    let watchdog_redis = Arc::new(OnceCell::new());
    let mut jobs = JoinSet::new();
    let mut cursor = 0;
    loop {
        let wait = tokio::time::sleep(Duration::from_secs(1));
        tokio::pin!(wait);
        loop {
            tokio::select! {
                () = &mut wait => break,
                Some(result) = jobs.join_next(), if !jobs.is_empty() => {
                    if let Err(error) = result {
                        tracing::warn!(%error, "legacy pipeline recovery task exited");
                    }
                }
            }
        }
        let Some(state) = app.upgrade() else { return };
        if jobs.len() >= MAX_RECOVERIES {
            continue;
        }
        let reservations = match next_attempts(
            &state.requests.mysql,
            state.requests.redis.as_ref(),
            &mut cursor,
            MAX_RECOVERIES - jobs.len(),
        )
        .await
        {
            Ok(reservations) if !reservations.is_empty() => reservations,
            Ok(_) => continue,
            Err(error) => {
                tracing::warn!(%error, "legacy pipeline inventory unavailable");
                continue;
            }
        };
        for reservation in reservations {
            let state = state.clone();
            let watchdog_redis = watchdog_redis.clone();
            jobs.spawn(async move {
                if let Err(error) = Box::pin(recover_reserved(&state, &watchdog_redis, &reservation)).await {
                    tracing::warn!(%error, member = reservation.member(), "shared terminal recovery will retry");
                }
            });
        }
    }
}

async fn next_attempts(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    cursor: &mut i64,
    available: usize,
) -> CheckResult<Vec<Reservation>> {
    let redis = optional_redis.expect("legacy recovery requires Redis");
    let page = pipeline_recovery::scan(mysql, *cursor).await?;
    *cursor = pipeline_recovery::index(redis, &page, epoch).await?;
    let sampled = epoch().as_secs_f64();
    let now = Duration::try_from_secs_f64(sampled)?;
    Ok(pipeline_recovery::reserve_due(redis, now, available).await?)
}

fn epoch() -> Duration {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
}

pub(super) async fn recover_reserved(
    state: &Arc<DispatchResources>,
    watchdog_redis: &OnceCell<RedisService>,
    reservation: &Reservation,
) -> anyhow::Result<()> {
    if let Some(member) = state
        .recovery_mode
        .native_queue()
        .decode(reservation.member())
    {
        return super::recover(state, member, Some(reservation)).await;
    }
    let cache = state
        .requests
        .redis
        .as_ref()
        .expect("legacy recovery requires Redis");
    let watchdog = watchdog_redis
        .get_or_try_init(|| watchdog(cache))
        .await
        .map_err(anyhow::Error::from_boxed)?;
    recover(state, watchdog, reservation)
        .await
        .map_err(anyhow::Error::from_boxed)
}

async fn recover(
    state: &Arc<DispatchResources>,
    watchdog: &RedisService,
    reservation: &Reservation,
) -> CheckResult<()> {
    let redis = state
        .requests
        .redis
        .as_ref()
        .expect("legacy recovery requires Redis");
    reservation
        .with_current(redis, watchdog, |key| {
            recover_locked(state, redis, reservation, key)
        })
        .await?;
    Ok(())
}

async fn recover_locked(
    state: &Arc<DispatchResources>,
    redis: &RedisService,
    reservation: &Reservation,
    key: HandoffKey,
) -> CheckResult<()> {
    let tables = state
        .requests
        .task_store
        .message_edit_tables(key.task_id())
        .await?;
    let mysql = state
        .requests
        .mysql
        .route(crate::task_routing::ByTaskId(key.task_id() as u64));
    let (prepared, retired) = mysql
        .with_transaction(async |tx| match verify_on(tx, &tables, key).await? {
            Verification::Ready(intent) if intent.next_pair.is_some() => {
                let advance = load_legacy_prepared_on(tx, &tables, &intent).await?;
                Ok((advance.map(|advance| (intent, advance)), false))
            }
            Verification::Missing => {
                let retired = retire_missing_on(tx, &tables, key).await?;
                Ok((None, retired))
            }
            _ => Ok((None, false)),
        })
        .await?;
    if retired {
        reservation.retire_current(redis).await?;
    }
    let Some((intent, advance)) = prepared else {
        return Ok(());
    };
    let child = advance.pair.assistant_subtask_id;
    if pipeline_recovery::execution_active(redis, key.task_id(), child).await? {
        return Ok(());
    }
    let user = crate::user_reader::user_entity_by_id(&state.requests.mysql, advance.user_id)
        .await?
        .ok_or("Legacy pipeline owner no longer exists")?;
    let history = prepare_history(
        &state.requests.mysql,
        &state.requests.task_store,
        redis,
        &advance,
    )
    .await?;
    if memory_context::is_group_chat(&advance.task_json)
        && let Err(error) = notify_group(&state.requests.mysql, redis, &advance).await
    {
        tracing::warn!(%error, task_id = key.task_id(), "legacy pipeline group notification failed");
    }
    let job = pipeline::prepare_dispatch(state, &advance, Some(&user.git_info))
        .await
        .map_err(|error| format!("Could not prepare legacy child dispatch: {error:?}"))?;
    let permit = state
        .hooks
        .responses_dispatch
        .reserve()
        .ok_or("Pipeline dispatch queue unavailable")?;
    if !mysql
        .with_transaction(async |tx| claim_prepared_on(tx, &tables, &intent).await)
        .await?
    {
        return Ok(());
    }
    emit_child(
        &state.requests.mysql,
        &state.requests.task_store,
        redis,
        &advance,
    )
    .await?;
    let acceptance = match job.submit(permit).await? {
        PipelineAcceptance::ExecutorManager => Acceptance::ExecutorManager,
        PipelineAcceptance::Stream => Acceptance::Stream,
    };
    let acknowledged = mysql
        .with_transaction(async |tx| {
            acknowledge_prepared_on(tx, &tables, &intent, acceptance).await
        })
        .await?;
    if acknowledged
        && acceptance == Acceptance::ExecutorManager
        && mysql
            .with_transaction(async |tx| retire_missing_on(tx, &tables, key).await)
            .await?
    {
        reservation.retire_current(redis).await?;
    }
    if !intent.dispatch_acknowledged
        && crate::socketio::chat_send::is_memory_enabled_for_user(&user.preferences)
        && let Err(error) = save_memory(
            &state.requests.mysql,
            &state.requests.task_store,
            &state.hooks.responses_dispatch,
            &advance,
            history,
        )
        .await
    {
        tracing::warn!(%error, task_id = key.task_id(), "legacy pipeline memory save was skipped");
    }
    Ok(())
}

async fn notify_group(
    mysql: &MysqlService,
    redis: &RedisService,
    advance: &PipelineStageAdvance,
) -> CheckResult<()> {
    let recipients: Vec<i64> = mysql.fetch_all(
        "SELECT DISTINCT user_id FROM resource_members WHERE resource_type = 'task' AND resource_id = ? \
         AND status = 'approved' AND copied_resource_id = 0 AND user_id <> ?",
        (advance.task_id, advance.user_id),
    ).await?;
    let status = advance
        .task_json
        .pointer("/status/status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("PENDING");
    let progress = advance
        .task_json
        .pointer("/status/progress")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let payload = json!({"task_id": advance.task_id, "status": status, "progress": progress});
    for user in recipients {
        socketio::publish_emit_in_room(
            redis,
            "task:status",
            &format!("user:{user}"),
            payload.clone(),
        )
        .await?;
    }
    Ok(())
}

async fn prepare_history(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    redis: &RedisService,
    advance: &PipelineStageAdvance,
) -> CheckResult<Vec<SubtaskRow>> {
    let repository = ChatHistoryRepository::new(mysql, task_store.as_ref());
    let rows = wegent_chat_history::prior_subtasks(
        &repository,
        advance.task_id,
        i32::try_from(advance.user_id)?,
        advance.message_id,
    )
    .await
    .map_err(|error| format!("Could not resolve legacy child history: {error:?}"))?;
    crate::background_jobs::subscription::history::initialize_from_subtasks(
        redis,
        advance.task_id,
        rows.iter()
            .map(|row| {
                (
                    i64::from(row.message_id),
                    row.status.clone(),
                    row.role.clone(),
                    row.prompt.clone().unwrap_or_default(),
                    row.result
                        .as_ref()
                        .map(|result| result.0.clone())
                        .unwrap_or_default(),
                )
            })
            .collect(),
    )
    .await?;
    Ok(rows)
}

async fn emit_child(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    redis: &RedisService,
    advance: &PipelineStageAdvance,
) -> CheckResult<()> {
    let mut message = pipeline::user_message(advance);
    let user_subtask = task_store
        .refresh_subtask(advance.task_id, advance.pair.user_subtask_id)
        .await?
        .ok_or("Saved pipeline user message disappeared")?;
    if let Some(created_at) = crate::socketio::chat_trigger::subtask_created_at(&user_subtask) {
        message["created_at"] = json!(crate::socketio::chat_trigger::iso_datetime(created_at));
    }
    message["contexts"] = contexts::context_briefs(mysql, advance.pair.user_subtask_id).await?;
    let task_room = format!("task:{}", advance.task_id);
    socketio::publish_emit_in_room(redis, "chat:message", &task_room, message).await?;
    let payload = json!({"task_id": advance.task_id, "status": "RUNNING", "progress": 0});
    for room in [task_room, format!("user:{}", advance.user_id)] {
        socketio::publish_emit_in_room(redis, "task:status", &room, payload.clone()).await?;
    }
    Ok(())
}

async fn save_memory(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    responses_dispatch: &Arc<crate::responses::dispatch::ResponsesDispatch>,
    advance: &PipelineStageAdvance,
    history: Vec<SubtaskRow>,
) -> CheckResult<()> {
    let user_id = advance.user_id;
    let mut rows = Vec::with_capacity(history.len());
    for entry in history {
        if let Some(row) = task_store.refresh_subtask(entry.task_id, entry.id).await? {
            rows.push(row);
        }
    }
    let is_group_chat = memory_context::is_group_chat(&advance.task_json);
    let messages = memory_context::build_loaded_context_messages(
        mysql,
        &rows,
        &advance.message,
        user_id,
        &advance.user_name,
        is_group_chat,
    )
    .await?;
    responses_dispatch.submit(DispatchJob::MemorySave(memory_context::SaveRequest {
        messages,
        user_id: user_id.to_string(),
        team_id: advance.team.id.to_string(),
        task_id: advance.task_id.to_string(),
        subtask_id: advance.pair.user_subtask_id.to_string(),
        workspace_id: memory_context::workspace_id(&advance.task_json),
        project_id: memory_context::metadata_project_id(Some(advance.project_id)),
        is_group_chat,
    }));
    Ok(())
}
