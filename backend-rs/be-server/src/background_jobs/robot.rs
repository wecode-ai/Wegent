//! Repair durable Robot execution state and wake Executor-owned pull consumers.

#[path = "robot_activity.rs"]
mod activity;
#[path = "robot_admission.rs"]
mod admission;
#[path = "robot_authority.rs"]
pub(crate) mod authority;
#[path = "robot_managed.rs"]
pub(crate) mod managed;
#[path = "robot_managed_jobs.rs"]
pub(crate) mod managed_jobs;
#[path = "robot_manager_failures.rs"]
mod manager_failures;
#[path = "robot_reports.rs"]
pub(crate) mod reports;
pub(crate) use wegent_project_coordination::project_execution as model;
#[path = "robot_projection.rs"]
pub(crate) mod projection;
#[path = "robot_ready.rs"]
pub(crate) mod ready;
#[path = "robot_state.rs"]
mod state;
#[path = "robot_wake.rs"]
mod wake;
pub(crate) use wake::cancel_binding;

#[cfg(test)]
pub(crate) use activity::tests::verify_issue_activity_projection;
#[cfg(test)]
pub(crate) use projection::tests::verify_managed_activity;
#[cfg(test)]
pub(crate) use state::verify_stall_guard;

pub(crate) use activity::{
    finish as finish_runtime_activity, project_runtime_completion, start_runtime_activity,
};
pub(crate) use state::ProjectCancellations;
pub(crate) use state::fail_preparation;
pub(crate) use state::{cancel, defer_workday};

use super::{BackgroundJobRegistry, JobContext, with_lock_watchdog};
use crate::AppState;
use anyhow::Result;
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use wegent_project_coordination::loop_item_executions::queue_targets;

const JOB: &str = "app.tasks.robot_queue_tasks.scan_robot_queue";
pub(super) const REFRESH_READY: &str = "robot_queue.refresh_ready";

/// Validate a recorded coordinator command without granting or dispatching work.
pub(crate) async fn coordination_context(
    app: &AppState,
    project: &str,
    scope: &str,
    actor: i64,
) -> Result<Option<Value>> {
    let row: Option<model::Execution> = app
        .mysql
        .fetch_optional(
            // Retries preserve the command scope after Runtime confirms the preceding attempt ended.
            format!("SELECT {} FROM loop_item_executions WHERE cloud_project_id=? AND execution_scope=? ORDER BY id DESC LIMIT 1", model::COLUMNS),
            (project, scope),
        )
        .await?;
    let Some(row) = row else { return Ok(None) };
    if row.assigner_user_id != actor
        || matches!(
            row.status.as_str(),
            "cancel_requested" | "cancelled" | "failed"
        )
        || !authority::authorized(app, &row).await?
    {
        return Ok(None);
    }
    Ok(row.context().get("project_coordination").cloned())
}

/// Resolve pending queue assignments before selecting a runnable execution.
pub(crate) async fn prepare_queued_assignments(app: &AppState) -> Result<()> {
    admission::prepare(app).await?;
    Ok(())
}

/// Publish one execution after its durable enqueue transaction commits.
pub(crate) async fn wake_after_enqueue(app: &AppState, execution_id: i64) {
    if app.redis.is_some()
        // The inline Issue creation path still owns the scheduler and dispatch
        // futures. Keep device selection and its provider I/O off that stack.
        && let Err(error) = Box::pin(wake::enqueue(app, execution_id)).await
    {
        tracing::warn!(%error, "Could not publish queued executions after commit");
    }
}

#[cfg(test)]
pub(crate) async fn refresh_ready_for_test(app: &AppState) -> Result<()> {
    wake::retry_due(app).await.map(|_| ())
}

static REQUEUED: AtomicU64 = AtomicU64::new(0);
static UNKNOWN: AtomicU64 = AtomicU64::new(0);
static DEPTH: AtomicU64 = AtomicU64::new(0);
static RUNNING: AtomicU64 = AtomicU64::new(0);

/// Python settings parse booleans from these strings; an absent value keeps the
/// scheduler enabled.
fn scheduler_enabled(value: Option<&str>) -> bool {
    !value.is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        )
    })
}

fn scan_interval() -> Result<Duration> {
    let interval = crate::config::env_or_dotenv("ROBOT_QUEUE_SCAN_INTERVAL_SECONDS")
        .map(|value| value.parse::<f64>())
        .transpose()?
        .unwrap_or(5.0);
    if !interval.is_finite() || interval <= 0.0 {
        anyhow::bail!("ROBOT_QUEUE_SCAN_INTERVAL_SECONDS must be finite and positive");
    }
    Ok(Duration::from_secs_f64(interval))
}

/// The standalone server owns managed Issue execution. Embedded deployments
/// can delegate it to another service without running a second scheduler.
pub fn register_managed_issues(
    registry: &mut BackgroundJobRegistry,
    app: Arc<AppState>,
) -> Result<()> {
    managed_jobs::register(registry, app, scan_interval()?)
}

pub(super) fn register(registry: &mut BackgroundJobRegistry, app: Arc<AppState>) -> Result<()> {
    let jobs = app.background_jobs.configuration();
    tracing::info!(
        scheduler = jobs.scheduler_enabled,
        worker = jobs.worker_enabled,
        redis = app.redis.is_some(),
        "Runtime queue refresh configuration"
    );
    let interval = scan_interval()?;
    let configured_scheduler = crate::config::env_or_dotenv("ROBOT_QUEUE_SCHEDULER_ENABLED");
    let scheduler_enabled = scheduler_enabled(configured_scheduler.as_deref());
    let ready_app = app.clone();
    registry.register(REFRESH_READY, move |context, _| {
        let app = ready_app.clone();
        async move {
            if !scheduler_enabled {
                return Ok(json!({"status":"skipped","reason":"scheduler_disabled"}));
            }
            Ok(with_lock_watchdog(
                &app.background_jobs,
                &context,
                "wegent:lock:refresh_robot_ready",
                Duration::from_secs(120),
                async {
                    let processed = wake::retry_due(&app).await?;
                    Ok(json!({"status":"ok","processed":processed}))
                },
            )
            .await?
            .unwrap_or(json!({"status":"skipped","reason":"lock_held_by_another_instance"})))
        }
    })?;
    registry.max_failures(REFRESH_READY, 1)?;
    if scheduler_enabled {
        registry.fixed_rate(REFRESH_READY, interval, false)?;
        registry.start_deadline(REFRESH_READY, interval)?;
    }
    registry.register(JOB, move |context, _| {
        let app = app.clone();
        async move {
            if !scheduler_enabled {
                return Ok(json!({"status":"skipped","reason":"scheduler_disabled"}));
            }
            Ok(with_lock_watchdog(
                &app.background_jobs,
                &context,
                "wegent:lock:scan_robot_queue",
                Duration::from_secs(120),
                scan(&app, &context).boxed(),
            )
            .await?
            .unwrap_or(json!({"status":"skipped","reason":"lock_held_by_another_instance"})))
        }
    })?;
    registry.max_failures(JOB, 1)?;
    if scheduler_enabled {
        registry.fixed_rate(JOB, interval, false)?;
        registry.start_deadline(JOB, interval)?;
    }
    Ok(())
}

async fn scan(app: &Arc<AppState>, context: &JobContext) -> Result<Value> {
    let revoked = authority::sweep(app).await?;
    let (requeued, unknown) = state::recover(app, context, &revoked).await?;
    REQUEUED.fetch_add(requeued as u64, Ordering::Relaxed);
    UNKNOWN.fetch_add(unknown as u64, Ordering::Relaxed);
    let stalled = state::stalled(app).await?;
    wake::cancels(app, &stalled, "stalled").await;
    DEPTH.store(queue_count(app, "queued").await?, Ordering::Relaxed);
    RUNNING.store(queue_count(app, "running").await?, Ordering::Relaxed);
    let devices = ready_targets(app).await?;
    wake::publish_scan(app.socketio_redis.as_ref().or(app.redis.as_ref()), devices).await?;
    Ok(
        json!({"status":"ok","requeued":requeued,"unknown":unknown,"reconciled":0,"stalled":stalled.len()}),
    )
}

async fn ready_targets(app: &Arc<AppState>) -> Result<std::collections::BTreeSet<(i64, String)>> {
    admission::prepare(app).await?;
    let cloud = crate::runner_cloud_models::RunnerCloudModels::for_scan(app);
    let mut devices = queue_targets::execution_targets(
        &app.mysql,
        app.redis.as_ref(),
        &cloud,
        &ProjectCancellations(Arc::clone(app)),
    )
    .await?;
    let now = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now());
    queue_targets::append_due_cleanup(&app.mysql, &mut devices, now.naive_utc()).await?;
    Ok(devices)
}

pub(crate) async fn consume_queues_background(app: &Arc<AppState>) -> Result<()> {
    for (owner, device) in ready_targets(app).await? {
        wake::notify(app, owner, &device).await?;
    }
    Ok(())
}

async fn queue_count(app: &AppState, status: &str) -> Result<u64> {
    let (count,): (i64,) = app.mysql.fetch_one(
        "SELECT count(loop_item_executions.id) AS count_1 FROM loop_item_executions WHERE loop_item_executions.status = ?", (status,)
    ).await?;
    Ok(u64::try_from(count)?)
}

#[cfg(test)]
mod scheduler_tests {
    use super::scheduler_enabled;

    #[test]
    fn scheduler_enabled_follows_python_boolean_settings() {
        assert!(scheduler_enabled(None));
        for value in ["1", "true", "yes", "on", "TRUE", "Yes", "ON"] {
            assert!(scheduler_enabled(Some(value)), "{value} should enable");
        }
        for value in ["0", "false", "no", "off", "FALSE", "No", "OFF"] {
            assert!(!scheduler_enabled(Some(value)), "{value} should disable");
        }
    }
}

#[cfg(test)]
mod metrics_tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

    #[tokio::test]
    async fn queue_counts_decode_signed_bigint_and_reject_negative_values() {
        for count in [0, i64::MAX, -1] {
            let fixture = MysqlRows::start(move |_| vec![("count_1", Value::I64(count))]).await;
            let app = crate::app_test_support::app(fixture.mysql.clone());
            for status in ["queued", "running"] {
                let result = queue_count(&app, status).await;
                if count < 0 {
                    assert!(result.unwrap_err().is::<std::num::TryFromIntError>());
                } else {
                    assert_eq!(result.unwrap(), count as u64);
                }
            }
            assert_eq!(fixture.queries().len(), 2);
        }
    }
}

pub(crate) fn prometheus() -> String {
    format!(
        "# HELP robot_queue_recovered_total Robot queue runs recovered by lease expiry\n# TYPE robot_queue_recovered_total counter\nrobot_queue_recovered_total{{action=\"requeued\"}} {}\nrobot_queue_recovered_total{{action=\"unknown\"}} {}\n# HELP robot_queue_depth Number of queued robot runs\n# TYPE robot_queue_depth gauge\nrobot_queue_depth {}\n# HELP robot_queue_running Number of running robot runs\n# TYPE robot_queue_running gauge\nrobot_queue_running {}\n",
        REQUEUED.load(Ordering::Relaxed),
        UNKNOWN.load(Ordering::Relaxed),
        DEPTH.load(Ordering::Relaxed),
        RUNNING.load(Ordering::Relaxed)
    )
}
