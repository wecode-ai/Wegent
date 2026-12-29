//! A scheduling attempt completes after dispatch; business completion is callback driven.
use super::{
    context,
    model::{self, Execute},
    state,
};
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::responses::{create::resolution, dispatch::DispatchResources};
use crate::task_store::TaskStore;
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::MysqlTransaction;
use brz_redis::RedisService;
use brz_schedule::Completion;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

pub(super) async fn execute(
    app: Arc<DispatchResources>,
    ctx: brz_schedule::JobContext,
    input: Execute,
) -> Result<Completion> {
    let key = format!("wegent:lock:subscription_execution:{}", input.execution_id);
    wegent_job_runtime::with_delivery_lock(
        &app.hooks.background_jobs,
        &ctx,
        &key,
        Duration::from_secs(120),
        || async {
            let mut version = None;
            match execute_inner(&app, &input, &mut version).await {
                Ok(value) => Ok(Completion::Success(value)),
                Err(error) => {
                    let dispatch = error.downcast_ref::<super::dispatch::DispatchError>();
                    tracing::error!(
                        execution_id=input.execution_id,
                        subscription_id=input.subscription_id,
                        stage = dispatch.map(|e| e.stage),
                        request_id = dispatch.map(|e| e.request_id.as_str()),
                        task_id = dispatch.map(|e| e.task_id),
                        subtask_id = dispatch.map(|e| e.subtask_id),
                        status = dispatch.map(|e| e.status),
                        reason = dispatch.and_then(|e| e.reason),
                        %error,
                        "subscription dispatch failed"
                    );
                    if record_failure(
                        &app.requests.mysql,
                        app.requests.redis.as_ref(),
                        &input,
                        &error,
                        ctx.failures,
                        version,
                    )
                    .await?
                    {
                        return Err(error);
                    }
                    Ok(Completion::Failure {
                        error: error.to_string(),
                        retry_at_ms: None,
                    })
                }
            }
        },
    )
    .await
    .map(|v| {
        v.unwrap_or_else(|| {
            Completion::Success(json!({"status":"skipped","reason":"execution_locked"}))
        })
    })
}
pub(super) async fn record_failure(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    input: &Execute,
    error: &anyhow::Error,
    failures: u32,
    version: Option<i64>,
) -> Result<bool> {
    let message = error.to_string();
    let retries = model::setting("FLOW_DEFAULT_RETRY_COUNT", 1);
    let id = input.execution_id;
    let retryable = !error.is::<context::Permanent>() && u64::from(failures) < retries;
    let (retry, changed) = mysql
        .with_transaction(async |tx| {
            let current: Option<(i64, String, i64)> = tx
                .fetch_optional(
                    "SELECT task_id,status,version FROM background_executions \
             WHERE id=? AND subscription_id=? FOR UPDATE",
                    (id, input.subscription_id),
                )
                .await?;
            let Some((task, status, current_version)) = current else {
                return Ok((retryable, None));
            };
            // A stale delivery cannot fail a newer claim or an already delivered turn.
            if model::terminal(&status) || version.map_or(task != 0, |v| v != current_version) {
                return Ok((false, None));
            }
            if !error.is::<context::Permanent>() && retry_unlinked(task, &status, failures, retries)
            {
                tx.execute(
                    "UPDATE background_executions SET retry_attempt=retry_attempt+1, \
                 error_message=?,updated_at=UTC_TIMESTAMP(),version=version+1 WHERE id=?",
                    (message.as_str(), id),
                )
                .await?;
                return Ok((true, None));
            }
            let changed =
                state::transition_cached_in(tx, redis, id, "FAILED", None, Some(&message)).await?;
            Ok((false, changed))
        })
        .await?;
    if let (Some(row), Some(redis)) = (changed, redis)
        && let Err(error) = state::emit(mysql, redis, &row).await
    {
        tracing::warn!(execution_id=id,%error,"subscription failure notification failed");
    }
    Ok(retry)
}

fn retry_unlinked(task: i64, status: &str, failures: u32, retries: u64) -> bool {
    task == 0 && !model::terminal(status) && u64::from(failures) < retries
}
fn unix_seconds() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock predates the Unix epoch")
        .as_secs_f64()
}

async fn execute_inner(
    app: &Arc<DispatchResources>,
    input: &Execute,
    version: &mut Option<i64>,
) -> Result<Value> {
    let start = unix_seconds();

    tracing::debug!(
        execution_id = input.execution_id,
        timeout_seconds = input.timeout_seconds,
        "Starting subscription dispatch"
    );
    let Some(mut data) =
        context::load(&app.requests.mysql, &app.requests.task_store, input).await?
    else {
        return Ok(json!({"status":"skipped","reason":"execution_terminal"}));
    };
    *version = Some(data.execution.version);
    // Resume committed, undispatched turns after a crash. Delivered turns keep
    // their business state until the actual callback or timeout sweep arrives.
    let pending = if data.execution.task_id > 0 {
        context::pending_session(&app.requests.mysql, &app.requests.task_store, &data).await?
    } else {
        None
    };
    if data.execution.task_id > 0 && pending.is_none() {
        return Ok(
            json!({"status":"success","task_id":data.execution.task_id,"execution_id":input.execution_id,"subscription_id":input.subscription_id}),
        );
    }
    // `_cancel_non_workday_execution`: drop queued scheduled work that reached a
    // China rest day before it started.
    let trigger_config = model::trigger_config(&data.subscription.json.0);
    if super::workday::cron_workday_only(&data.execution.trigger_type, &trigger_config) {
        let now = chrono::Utc::now().naive_utc();
        if !super::workday::is_china_workday(now)? {
            state::transition(
                &app.requests.mysql,
                app.requests.redis.as_ref(),
                data.execution.id,
                "CANCELLED",
                None,
                Some("Scheduled execution cancelled: today is not a China statutory workday"),
            )
            .await?;
            return Ok(json!({"status":"cancelled","message":"Not a China statutory workday"}));
        }
    }
    let (setup, bots, bot) = match pending {
        Some(setup) => {
            let (bots, bot) = bots(
                &app.requests.mysql,
                &app.requests.entity_resolvers,
                &app.requests.erp,
                app.requests.kind_cache_redis.as_ref(),
                &data,
            )
            .await?;
            (setup, bots, bot)
        }
        None => {
            prepare_bound_task(
                &app.requests.mysql,
                app.requests.redis.as_ref(),
                &app.requests.task_store,
                &app.hooks.background_jobs,
                &mut data,
            )
            .await?;
            context::create(
                app.requests.resource_lookup(),
                &app.requests.task_store,
                &app.requests.erp,
                app.requests.kind_cache_redis.as_ref(),
                &mut data,
            )
            .await?
        }
    };
    let task_id = setup.task_id;
    if data.execution.task_id == 0 {
        data.execution.task_id = task_id;
        data.execution.version += 1;
        *version = Some(data.execution.version);
        // Report only committed inserts, never replayed turns or rolled-back claims.
        if let (Some(redis), Some(created)) =
            (app.requests.redis.as_ref(), setup.assistant_created_at)
            && let Err(error) = crate::task_run_metrics::record_inserted_assistant_subtask(
                redis,
                setup.assistant_subtask_id,
                created,
            )
            .await
        {
            tracing::warn!(%error, "subscription task metrics publish failed");
        }
    }
    super::dispatch::submit(app, data, setup, bots, bot).await?;
    let end = unix_seconds();
    Ok(
        json!({"status":"success","subscription_id":input.subscription_id,"execution_id":input.execution_id,"task_id":task_id,"duration":end-start}),
    )
}

pub(crate) async fn mark_running(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    task: i64,
    subtask: i64,
    user: i64,
) -> Result<()> {
    let changed = wegent_execution_completion::persist::mark_subscription_running(
        mysql,
        redis,
        task_store.as_ref(),
        task,
        subtask,
        user,
    )
    .await?;
    anyhow::ensure!(changed, "Subscription turn is no longer dispatchable");
    Ok(())
}

#[path = "subscription_cancel.rs"]
mod cancel;
pub(crate) use cancel::cancel_task;

pub(super) async fn cancel_linked_task(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    jobs: &crate::background_jobs::BackgroundJobsClient,
    task: i64,
    owner: i64,
    execution: i64,
) -> Result<bool> {
    cancel::cancel_scoped_task(
        mysql,
        redis,
        task_store,
        jobs,
        task,
        owner,
        cancel::CancellationScope::Execution(execution),
    )
    .await
}

pub(super) async fn bots(
    mysql: &MysqlService,
    resolvers: &EntityResolvers,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    kind_cache_redis: Option<&RedisService>,
    data: &context::ContextData,
) -> Result<(resolution::TeamBots, resolution::KindRow)> {
    let mut cache = crate::task_skills::kinds::KindCacheStore::new(
        mysql,
        kind_cache_redis,
        erp.as_ref(),
        resolvers,
    );
    cache.use_kind_cache = kind_cache_redis.is_some();
    let bots = resolution::resolve_team_bots(&cache, data.team.user_id, &data.team.json.0).await?;
    let bot = cache
        .get_by_name_and_namespace_row(
            data.team.user_id,
            "Bot",
            &bots.first_bot_namespace,
            &bots.first_bot_name,
        )
        .await?
        .map(resolution::kinds_row)
        .context("Subscription Bot is unavailable")?;
    Ok((bots, bot))
}

async fn prepare_bound_task(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    jobs: &crate::background_jobs::BackgroundJobsClient,
    data: &mut context::ContextData,
) -> Result<()> {
    use wegent_task_store::{
        projection::task_column,
        task_store::{active_task_projection_statement, task_by_id_refresh_statement},
    };
    let id = std::mem::take(&mut data.bound_task);
    if !data.preserve_history || id <= 0 {
        return Ok(());
    }
    let table = task_store.message_edit_tables(id).await?.tasks;
    let Some(row): Option<brz_mysql::MysqlRow> = mysql
        .with_transaction(async |tx| {
            tx.fetch_optional(
                active_task_projection_statement(&table).replace('?', &id.to_string()),
                (),
            )
            .await
        })
        .await?
    else {
        return Ok(());
    };
    let owner = data.subscription.user_id;
    if task_column::<i64>(&row, "user_id") != Some(owner) {
        return Ok(());
    }
    let crd = task_column::<brz_mysql::Json<Value>>(&row, "json")
        .context("Missing bound task document")?
        .0;
    if matches!(
        crd["status"]["status"].as_str(),
        Some("RUNNING" | "PENDING" | "CANCELLING")
    ) {
        if !cancel::cancel_scoped_task(
            mysql,
            redis,
            task_store,
            jobs,
            id,
            owner,
            cancel::CancellationScope::Placement(&crd, data),
        )
        .await?
        {
            anyhow::ensure!(
                !context::target_changed(&crd, data.device.as_deref()),
                "Could not stop the old subscription execution before switching devices"
            );
            return Ok(());
        }
        // Cancellation commits independently. Recheck ownership and reload
        // the execution, team and principal before starting a new turn.
        mysql
            .with_transaction(async |mysql| {
                let refreshed: brz_mysql::MysqlRow = mysql
                    .fetch_one(
                        task_by_id_refresh_statement(&table).replace('?', &id.to_string()),
                        (),
                    )
                    .await?;
                let execution: Option<(i64,)> = mysql
                    .fetch_optional(
                        "SELECT id FROM background_executions WHERE id=? AND subscription_id=? \
             AND user_id=? AND status='RUNNING' AND task_id=0 AND version=?",
                        (
                            data.execution.id,
                            data.subscription.id,
                            owner,
                            data.execution.version,
                        ),
                    )
                    .await?;
                if refreshed.get_required::<i64>("user_id")? != owner || execution.is_none() {
                    return Ok(false);
                }
                data.team = mysql
                    .fetch_one(
                        format!(
                            "SELECT {} FROM kinds WHERE kinds.id = {}",
                            model::kind_projection(),
                            data.team.id
                        ),
                        (),
                    )
                    .await?;
                let user: brz_mysql::MysqlRow = mysql
                    .fetch_one(
                        wegent_identity::user_reader::USER_BY_ID_QUERY
                            .replace("? LIMIT 1", &owner.to_string()),
                        (),
                    )
                    .await?;
                data.username = user.get_required("users_user_name")?;
                data.preferences = user.get_required("users_preferences")?;
                Ok(true)
            })
            .await?
            .then_some(())
            .context("execution or owner changed while cancelling task")?;
    }
    data.bound_task = id;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_undispatched_executions_with_retry_budget_retry() {
        assert!(retry_unlinked(0, "PENDING", 0, 1));
        assert!(retry_unlinked(0, "RUNNING", 0, 1));
        assert!(!retry_unlinked(0, "RUNNING", 1, 1));
        assert!(!retry_unlinked(9, "RUNNING", 0, 1));
        assert!(!retry_unlinked(0, "FAILED", 0, 1));
        assert!(!retry_unlinked(0, "PENDING", 0, 0));
    }
}
