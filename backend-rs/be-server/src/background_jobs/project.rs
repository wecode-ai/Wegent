// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Durable project-automation workers and completion projections.

#[path = "project_completion.rs"]
pub(crate) mod completion;
#[path = "project_runs.rs"]
mod runs;

pub(crate) use wegent_project_coordination::project_store as store;

#[path = "project_agents.rs"]
pub(crate) mod agents;
pub(crate) use wegent_project_coordination::project_authority as authority;
pub(crate) use wegent_project_coordination::project_device_access as device_access;
pub(crate) use wegent_project_coordination::project_profile as profile;
#[path = "project_queue.rs"]
pub(crate) mod queue;
#[path = "project_routing.rs"]
pub(crate) mod routing;
use wegent_project_coordination::project_routing_diagnostics as routing_diagnostics;
pub(crate) use wegent_project_coordination::project_runner_recovery as runner_recovery;
#[path = "project_runner_failover.rs"]
pub(crate) mod runner_failover;
#[path = "project_runtime_rpc.rs"]
pub(crate) mod runtime_rpc;

#[path = "project_managed.rs"]
pub(crate) mod managed;

#[path = "project_assignments.rs"]
pub(crate) mod assignments;
#[path = "project_groups.rs"]
pub(crate) mod groups;
pub(crate) use wegent_project_coordination::project_issues as issues;
#[path = "project_incoming.rs"]
pub(crate) mod incoming;
#[cfg(test)]
#[path = "project_mysql_tests.rs"]
mod mysql_tests;
#[path = "project_notifications.rs"]
pub(crate) mod notifications;
use super::BackgroundJobRegistry;
use crate::state::AppState;
use anyhow::Result;
use serde_json::Value;
use std::sync::Arc;
use wegent_project_polling::{PendingEvents, PollingState};
use wegent_project_scheduler::{
    self as scheduler, AssignmentTarget, AutomationHost, DispatchStatus, Scheduler,
};

impl AppState {
    pub(crate) async fn process_issue_automation(&self, id: &str) -> Result<usize> {
        scheduler::process(&AutomationGateway::new(self).scheduler(), id).await
    }

    pub(crate) async fn process_claimed_issue(
        &self,
        event: scheduler::ClaimedEvent,
    ) -> Result<usize> {
        scheduler::process_claimed(&AutomationGateway::new(self).scheduler(), event).await
    }

    pub(crate) fn project_issues(&self) -> issues::IssueStore<'_> {
        issues::IssueStore {
            mysql: &self.mysql,
            credential_key: &self.auth.jwt_key,
        }
    }
}

pub(crate) struct AutomationGateway<'a> {
    state: &'a AppState,
}

impl<'a> AutomationGateway<'a> {
    pub(crate) fn new(state: &'a AppState) -> Self {
        Self { state }
    }

    fn scheduler(&self) -> Scheduler<'_> {
        Scheduler {
            mysql: &self.state.mysql,
            credential_key: &self.state.auth.jwt_key,
            host: self,
        }
    }
}

#[async_trait::async_trait]
impl AutomationHost for AutomationGateway<'_> {
    fn generated_queue_prefix(&self) -> Option<&std::sync::OnceLock<bool>> {
        Some(&self.state.issue_automation_events.generated_prefix)
    }

    async fn handoff_feedback(
        &self,
        event: &scheduler::AutomationEvent,
        source_rule: &str,
        revision: &str,
    ) -> Result<scheduler::FeedbackHandoff> {
        crate::cloud_projects::issue_creation::handoff_feedback(
            self.state,
            event,
            source_rule,
            revision,
        )
        .await
    }

    async fn assign(
        &self,
        project: &store::Node,
        rule: &store::Node,
        run: &store::Node,
        target: AssignmentTarget,
        context: Value,
        instructions: &str,
    ) -> Result<()> {
        assignments::assign(
            self.state,
            project,
            rule,
            run,
            target,
            context,
            instructions,
        )
        .await
    }

    async fn assign_group(
        &self,
        project: &store::Node,
        rule: &store::Node,
        run: &store::Node,
        group_id: &str,
        context: Value,
    ) -> Result<()> {
        groups::assign(self.state, project, rule, run, group_id, context).await
    }

    async fn finish_dispatch(&self, run_id: &str, status: DispatchStatus<'_>) -> Result<()> {
        let mysql = &self.state.mysql;
        match (self.state.redis.as_ref(), status) {
            (Some(redis), DispatchStatus::Failed(error)) => {
                completion::dispatch_failed(mysql, redis, run_id, error).await?;
            }
            (Some(redis), DispatchStatus::Skipped(note)) => {
                completion::dispatch_skipped(mysql, redis, run_id, note).await?;
            }
            (None, DispatchStatus::Failed(error)) => {
                let description: String = error.chars().take(2000).collect();
                mysql.execute("UPDATE loop_items SET status='failed',description=?,version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped')",(description,run_id)).await?;
            }
            (None, DispatchStatus::Skipped(note)) => {
                mysql.execute("UPDATE loop_items SET status='skipped',description=?,completed_at=UTC_TIMESTAMP(6),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status IN ('pending','queued')",(note,run_id)).await?;
            }
        }
        Ok(())
    }

    fn wake_continuation(&self, receipt_id: String) {
        crate::cloud_projects::issue_creation::delivery::submit_event(self.state, receipt_id);
    }

    async fn device_alias_revision(&self, owner: i64) -> Option<String> {
        crate::device_identity_lock::alias_revision(self.state.redis.as_ref()?, owner).await
    }

    async fn continuation_hint(&self, key: &str) -> Option<String> {
        use brz_redis::Redis;
        self.state
            .redis
            .as_ref()?
            .get::<_, String>(key)
            .await
            .ok()
            .flatten()
    }

    async fn remember_continuation(&self, keys: &[String], run: &str, ttl_seconds: i64) {
        use brz_redis::Redis;
        let Some(redis) = self.state.redis.as_ref() else {
            return;
        };
        // One bounded write for this device's aliases. The keys share a
        // cluster slot. Missed or expired hints use ordinary device resolution.
        let _: Result<i64, _> = redis.eval(
            "for _, key in ipairs(KEYS) do redis.call('SET', key, ARGV[1], 'EX', ARGV[2]) end return 1",
            keys.to_vec(), [run, ttl_seconds.to_string().as_str()],
        ).await;
    }

    async fn prepare_continuation(
        &self,
        binding: &store::Node,
        device: &wegent_project_scheduler::ContinuationDevice,
        prompt: &str,
        selection: Option<&Value>,
    ) -> Result<Value> {
        runtime_rpc::prepare_continuation(self.state, binding, device, prompt, selection).await
    }

    async fn send_continuation(
        &self,
        binding: &store::Node,
        device: &wegent_project_scheduler::ContinuationDevice,
        payload: Value,
    ) -> Result<()> {
        runtime_rpc::send_continuation(self.state, binding, device, payload).await
    }
}

#[async_trait::async_trait]
impl PendingEvents for AutomationGateway<'_> {
    async fn process_pending(&self) -> Result<usize> {
        scheduler::pending(&self.scheduler()).await
    }
}

// -1 distinguishes an empty queue from an action younger than one second.
static WORKBENCH_BACKLOG_AGE: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(-1);

pub(crate) fn workbench_prometheus() -> String {
    let age = WORKBENCH_BACKLOG_AGE.load(std::sync::atomic::Ordering::Relaxed);
    format!(
        "# HELP wegent_workbench_actions_backlog Pending work remained after the last successful drain.\n\
         # TYPE wegent_workbench_actions_backlog gauge\n\
         wegent_workbench_actions_backlog {}\n\
         # HELP wegent_workbench_actions_oldest_pending_seconds Oldest pending action age sampled after the last successful drain.\n\
         # TYPE wegent_workbench_actions_oldest_pending_seconds gauge\n\
         wegent_workbench_actions_oldest_pending_seconds {}\n",
        u8::from(age >= 0),
        age.max(0)
    )
}

pub(super) const WORKBENCH_ACTIONS: &str = "project_workbench_actions";
const ALL_INCOMING: &str =
    "app.tasks.project_automation_tasks.check_pending_project_incoming_events";

fn project_interval() -> f64 {
    crate::config::env_or_dotenv("FLOW_SCHEDULER_INTERVAL_SECONDS")
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(60.0)
}

pub(super) fn register_workbench(
    registry: &mut BackgroundJobRegistry,
    state: Arc<AppState>,
) -> Result<()> {
    let interval = project_interval();
    let workbench_state = Arc::clone(&state);
    registry.register(WORKBENCH_ACTIONS, move |_, _| {
        let state = Arc::clone(&workbench_state);
        async move {
            let publisher =
                crate::socketio::handlers::WorkbenchEvents(state.socketio_redis.clone());
            let (processed, age) =
                wegent_project_coordination::cloud_projects::process_pending_actions(
                    &state.mysql,
                    &publisher,
                )
                .await?;
            WORKBENCH_BACKLOG_AGE.store(age.unwrap_or(-1), std::sync::atomic::Ordering::Relaxed);
            Ok(serde_json::json!(processed))
        }
    })?;
    registry.fixed_rate(
        WORKBENCH_ACTIONS,
        std::time::Duration::from_secs_f64(interval),
        false,
    )?;
    Ok(())
}

pub(crate) fn register(registry: &mut BackgroundJobRegistry, state: Arc<AppState>) -> Result<()> {
    let interval = project_interval();
    for (kind, name) in [
        (
            0,
            "app.tasks.project_automation_tasks.check_due_project_automations",
        ),
        (1, ALL_INCOMING),
        // Keep the migrated pending-event scan above. The extra native recovery
        // sweep was disabled before cutover and has no Python schedule to replay.
        // (3, incoming::RECOVER),
        (
            2,
            "app.tasks.project_automation_tasks.check_due_project_event_subscriptions",
        ),
    ] {
        let state = Arc::clone(&state);
        registry.register(name, move |_, _| {
            let state = Arc::clone(&state);
            async move {
                let count = match kind {
                    0 => scheduler::check(&AutomationGateway::new(&state).scheduler()).await?,
                    1 => AutomationGateway::new(&state).process_pending().await?,
                    3 => incoming::recover(&state).await?,
                    _ => {
                        wegent_project_polling::check(&PollingState {
                            mysql: &state.mysql,
                            http: &state.decision_http,
                            credential_key: &state.auth.jwt_key,
                            pending_events: &AutomationGateway::new(&state),
                        })
                        .await?
                    }
                };
                Ok(serde_json::json!(count))
            }
        })?;
        registry.fixed_rate(name, std::time::Duration::from_secs_f64(interval), false)?;
    }
    let incoming_state = Arc::clone(&state);
    registry.register(
        "app.tasks.project_automation_tasks.process_project_incoming_event",
        move |_, payload| {
            let state = Arc::clone(&incoming_state);
            async move {
                let id = payload["event_id"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("event_id is required"))?;
                Ok(serde_json::json!(
                    scheduler::process(&AutomationGateway::new(&state).scheduler(), id).await?
                ))
            }
        },
    )?;
    registry.register(
        "app.tasks.project_automation_tasks.execute_managed_project_automation",
        move |_, payload| {
            let state = Arc::clone(&state);
            async move { managed::execute(&state, serde_json::from_value(payload)?).await }
        },
    )?;
    Ok(())
}
