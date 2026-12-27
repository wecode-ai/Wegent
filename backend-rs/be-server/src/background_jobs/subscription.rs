//! Database-driven subscription scheduling and durable execution.

#[path = "subscription_cancel_api.rs"]
mod cancel_api;
#[path = "subscription_completion.rs"]
pub(crate) mod completion;
#[cfg(test)]
#[path = "subscription_completion_tests.rs"]
mod completion_tests;
#[path = "subscription_context.rs"]
mod context;
#[path = "subscription_delivery.rs"]
pub(crate) mod delivery;
#[path = "subscription_directives.rs"]
pub(crate) mod directives;
#[path = "subscription_dispatch.rs"]
mod dispatch;
#[path = "subscription_execution.rs"]
mod execution;
#[path = "subscription_history.rs"]
pub(crate) mod history;
#[cfg(test)]
#[path = "subscription_history_tests.rs"]
mod history_tests;
#[path = "subscription_model.rs"]
pub(crate) mod model;
#[cfg(test)]
#[path = "subscription_mysql_tests.rs"]
mod mysql_tests;
#[path = "subscription_schedule.rs"]
mod schedule;
pub(crate) use schedule::claim_wiki_slot;
#[path = "subscription_state.rs"]
pub(crate) mod state;

#[path = "subscription_webhook.rs"]
mod webhook;

#[path = "subscription_workday.rs"]
mod workday;

use super::BackgroundJobRegistry;
use crate::responses::dispatch::DispatchResources;
use std::{sync::Arc, time::Duration};

pub(crate) const SCAN: &str = "app.tasks.subscription_tasks.check_due_subscriptions";
pub(crate) const EXECUTE: &str = "app.tasks.subscription_tasks.execute_subscription_task";

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    state: Arc<DispatchResources>,
) -> anyhow::Result<()> {
    let requests = state.requests.clone();
    let jobs = state.hooks.background_jobs.clone();
    registry.register(SCAN, move |ctx, _| {
        let requests = requests.clone();
        let jobs = jobs.clone();
        async move { schedule::scan(&requests, &jobs, ctx).await }
    })?;
    registry.max_failures(SCAN, 1)?;
    registry.fixed_rate(
        SCAN,
        Duration::from_secs(model::setting("FLOW_SCHEDULER_INTERVAL_SECONDS", 60)),
        false,
    )?;
    let execute_state = state;
    registry.register_with_options(
        EXECUTE,
        super::HandlerOptions {
            timeout: Some(Duration::from_secs(
                model::setting("FLOW_DEFAULT_TIMEOUT_SECONDS", 600).saturating_add(60),
            )),
            retry_delay: Duration::from_secs(60),
            max_retry_delay: Duration::from_secs(600),
        },
        move |ctx, payload| {
            let state = execute_state.clone();
            async move {
                execution::execute(state, ctx, serde_json::from_value(payload)?)
                    .await
                    .map(super::Completion::Success)
            }
        },
    )?;
    registry.max_failures(
        EXECUTE,
        model::setting("FLOW_DEFAULT_RETRY_COUNT", 1) as u32 + 1,
    )?;
    Ok(())
}
