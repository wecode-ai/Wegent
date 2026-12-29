//! Rust background jobs, assembled after deployment-specific state injection.

mod cleanup;
mod configuration;
pub(crate) use configuration::client_from_env;
pub use wegent_job_runtime::config;
mod device;
pub(crate) mod execution;
pub(crate) mod git_credentials;

mod maintenance;
pub(crate) mod memory_cleanup;
pub mod notifications;

mod stale_executor;
pub(crate) mod stalled_sweep;
pub use stale_executor::{ExecutorCleanup, cleanup_stale_task_executor};
pub(crate) mod robot;
pub(crate) mod subscription;

pub(crate) mod plugins;
pub(crate) mod project;
pub mod video;

pub use brz_schedule::{Completion, HandlerOptions, JobContext, SubmitResult};
pub use wegent_job_runtime::BackgroundJobRegistry;
pub use wegent_job_runtime::BackgroundJobsClient;
pub(crate) use wegent_job_runtime::BackgroundJobsRuntime;
pub use wegent_job_runtime::with_lock_watchdog;

use std::sync::Arc;

pub(crate) fn register_public_jobs(
    registry: &mut BackgroundJobRegistry,
    state: &crate::AppState,
    runtime_observations: bool,
) -> anyhow::Result<()> {
    // The previous deployment enabled only robot_queue.refresh_ready in Rust.
    // Keep it and the migrated Python workers. Removing the old job filter must
    // not also activate unrelated maintenance, deliveries or workbench actions.
    // Re-enable these registrations only after independent worker validation.
    // The standalone entrypoint registers its own jobs separately.
    maintenance::register(
        registry,
        state.mysql.clone(),
        state.redis.clone(),
        state.background_jobs.clone(),
        state.repository_tokens.clone(),
        state.git_repositories.clone(),
    )?;
    cleanup::register(registry, state.completion_hooks().clone())?;
    memory_cleanup::register(
        registry,
        state.attachment_http.clone(),
        wegent_execution_request::memory_context::enabled(),
    )?;
    let stalled = state.completion_hooks().clone();
    registry.register("executor.stalled_sweep", move |_, _| {
        let state = stalled.clone();
        async move {
            stalled_sweep::sweep(&state).await?;
            Ok(serde_json::Value::Null)
        }
    })?;
    let seconds = crate::config::env_or_dotenv("TASK_STALLED_SWEEP_INTERVAL_SECONDS")
        .map(|value| value.parse::<u64>())
        .transpose()?
        .unwrap_or(10800);
    registry.interval(
        "executor.stalled_sweep",
        std::time::Duration::from_secs(seconds),
        true,
    )?;
    device::register(registry, state.completion_hooks().clone())?;
    project::register(
        registry,
        state.automation(),
        &state.shutdown,
        &state.decision_http,
        state.dispatch_resources().clone(),
    )?;
    robot::register(registry, &state.background_jobs, state.queue_scan().clone())?;
    subscription::register(registry, state.dispatch_resources().clone())?;
    plugins::register(
        registry,
        state.mysql.clone(),
        state.redis.clone(),
        state.background_jobs.clone(),
    )?;
    wegent_video_jobs::register(registry, state.dispatch_resources().video.clone())?;
    // Every gateway shares the observation routes. Only selected schedulers
    // and workers opt into the paired collection and delivery jobs.
    if runtime_observations {
        wegent_runtime_observations::register_jobs(
            registry,
            Arc::new(crate::runtime_observations::job_state(state)),
        )?;
    }
    Ok(())
}

#[allow(dead_code)]
fn register_native_jobs(
    registry: &mut BackgroundJobRegistry,
    state: &crate::AppState,
) -> anyhow::Result<()> {
    maintenance::register_native(
        registry,
        state.mysql.clone(),
        state.redis.clone(),
        state.background_jobs.clone(),
        state.attachment_http.clone(),
    )?;
    cleanup::register_native(registry, state.completion_hooks().clone())?;
    device::register_native(
        registry,
        state.devices().clone(),
        state.background_jobs.clone(),
    )?;
    project::register_workbench(registry, state.mysql.clone(), state.socketio_redis.clone())?;
    Ok(())
}

/// Only the standalone server runs managed Issues and external Agent delivery.
pub fn register_standalone_jobs(
    registry: &mut BackgroundJobRegistry,
    state: &crate::AppState,
) -> anyhow::Result<()> {
    robot::register_managed_issues(registry, state.dispatch_resources().clone())?;
    crate::external_agents::register_jobs(
        registry,
        state.mysql.clone(),
        state.redis.clone(),
        state.auth.clone(),
    )
}

#[tokio::test]
async fn cutover_keeps_queue_refresh_and_migrated_jobs_only() -> anyhow::Result<()> {
    let mysql = crate::migrations::connect("mysql://root@127.0.0.1:1/unused?ssl-mode=disabled")?;
    let mut registry = BackgroundJobRegistry::default();
    let state = crate::app_test_support::app(mysql);
    register_public_jobs(&mut registry, &state, false)?;
    let mut names = registry.registered_names().collect::<Vec<_>>();
    names.sort_unstable();
    let mut expected = vec![
        "app.tasks.plugin_marketplace_tasks.sync_plugin_upstreams",
        "app.tasks.project_automation_tasks.check_due_project_automations",
        "app.tasks.project_automation_tasks.check_due_project_event_subscriptions",
        "app.tasks.project_automation_tasks.check_pending_project_incoming_events",
        "app.tasks.project_automation_tasks.execute_managed_project_automation",
        "app.tasks.project_automation_tasks.process_project_incoming_event",
        "app.tasks.robot_queue_tasks.scan_robot_queue",
        "app.tasks.subscription_tasks.cancel_turn",
        "app.tasks.subscription_tasks.check_due_subscriptions",
        "app.tasks.subscription_tasks.execute_subscription_task",
        "app.tasks.video_tasks.poll_video_job",
        "device_heartbeat_monitor",
        "executor.stalled_sweep",
        "executor_cleanup",
        "repository_update",
        "robot_queue.refresh_ready",
        "video.recover_jobs",
    ];
    if wegent_execution_request::memory_context::enabled() {
        expected.push("memory.cleanup_deleted_task");
        expected.sort_unstable();
    }
    assert_eq!(names, expected);
    let shared_count = names.len();
    for enabled in [false, true] {
        let mut registry = BackgroundJobRegistry::default();
        register_public_jobs(&mut registry, &state, enabled)?;
        let shared = registry.registered_names().collect::<Vec<_>>();
        assert_eq!(shared.len(), shared_count + if enabled { 2 } else { 0 });
        assert_eq!(shared.contains(&"runtime_observation_collectors"), enabled);
        assert_eq!(shared.contains(&"runtime_observation_deliveries"), enabled);
        register_standalone_jobs(&mut registry, &state)?;
        let standalone = registry.registered_names().collect::<Vec<_>>();
        assert_eq!(standalone.len(), shared_count + if enabled { 7 } else { 5 });
        assert!(standalone.contains(&"external_agent_delivery"));
        assert!(standalone.contains(&"external_agent_a2a"));
        assert!(standalone.contains(&"external_agent_expiry"));
        assert!(standalone.contains(&"wegent.managed_issue.scan"));
        assert!(standalone.contains(&"wegent.managed_issue.execute"));
        assert_eq!(
            standalone.contains(&"runtime_observation_collectors"),
            enabled
        );
        assert_eq!(
            standalone.contains(&"runtime_observation_deliveries"),
            enabled
        );
    }
    Ok(())
}
