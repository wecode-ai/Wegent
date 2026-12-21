//! Rust background jobs, assembled after deployment-specific state injection.

mod cleanup;
mod configuration;
pub(crate) use configuration::client_from_env;
pub use wegent_job_runtime::config;
mod device;
pub(crate) mod execution;
pub(crate) mod git_credentials;

mod maintenance;
pub mod notifications;

mod stale_executor;
pub(crate) mod stalled_sweep;
pub use stale_executor::cleanup_stale_task_executor;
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
    state: Arc<crate::AppState>,
) -> anyhow::Result<()> {
    maintenance::register(registry, state.clone())?;
    cleanup::register(registry, state.clone())?;
    let stalled = state.clone();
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
    device::register(registry, state.clone())?;
    wegent_runtime_observations::register_jobs(
        registry,
        Arc::new(crate::runtime_observations::job_state(state.clone())),
    )?;
    project::register(registry, state.clone())?;
    crate::external_agents::register_jobs(registry, state.clone())?;
    robot::register(registry, state.clone())?;
    subscription::register(registry, state.clone())?;
    plugins::register(registry, state.clone())?;
    video::register(registry, state)?;
    Ok(())
}
