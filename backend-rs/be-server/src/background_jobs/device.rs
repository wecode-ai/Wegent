//! Fail attempts assigned to devices whose authoritative heartbeat expired.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result};
use brz_mysql::MysqlRow;
use serde_json::{Value, json};

use super::{BackgroundJobRegistry, JobContext, with_lock_watchdog};
use crate::{AppState, task_store_maintenance::MaintenanceScan};

const JOB: &str = "device_heartbeat_monitor";
pub(super) const RETENTION_JOB: &str = "device_registration_retention";

// Pause both startup and periodic retention without disabling heartbeat checks.
pub(super) fn register_native(
    registry: &mut BackgroundJobRegistry,
    state: Arc<AppState>,
) -> Result<()> {
    let retention_state = state;
    registry.register(RETENTION_JOB, move |context, _| {
        let state = retention_state.clone();
        async move {
            Ok(with_lock_watchdog(&state.background_jobs, &context,
                "wegent:lock:device_registration_retention", Duration::from_secs(300),
                async { Ok(json!({"removed": crate::device_records::retention::prune(&state, &context).await?})) }
            ).await?.unwrap_or_else(|| json!({"skipped":"lock_busy"})))
        }
    })?;
    registry.max_failures(RETENTION_JOB, 1)?;
    registry.timeout(RETENTION_JOB, None)?;
    registry.startup(RETENTION_JOB, Duration::from_secs(60))?;
    registry.interval(RETENTION_JOB, Duration::from_secs(3600), false)?;
    Ok(())
}

pub(super) fn register(registry: &mut BackgroundJobRegistry, state: Arc<AppState>) -> Result<()> {
    registry.register(JOB, move |context, _| {
        let state = state.clone();
        async move {
            Ok(with_lock_watchdog(
                &state.background_jobs,
                &context,
                "wegent:lock:device_heartbeat_monitor",
                Duration::from_secs(30),
                check_devices(&state, &context),
            )
            .await?
            .unwrap_or_else(|| json!({"skipped":"lock_busy"})))
        }
    })?;
    registry.max_failures(JOB, 1)?;
    registry.timeout(JOB, None)?;
    registry.startup(JOB, Duration::ZERO)?;
    registry.interval(JOB, Duration::from_secs(60), false)
}

#[derive(Debug, PartialEq, Eq)]
struct Candidate {
    id: i64,
    task_id: i64,
    message_id: i64,
    owner_id: i64,
    device_id: String,
}

impl Candidate {
    fn from_row(row: &MysqlRow) -> Result<Option<Self>> {
        // Column labels include the physical shard, but mapper order is stable.
        let column = |name| {
            wegent_task_store::task_store_statements::subtask_column_index(name)
                .expect("mapped subtask field")
        };
        let name = row
            .get_at::<Option<String>>(column("executor_name"))?
            .unwrap_or_default();
        let namespace = row
            .get_at::<Option<String>>(column("executor_namespace"))?
            .unwrap_or_default();
        let Some((owner_id, device_id)) = identity(&name, &namespace) else {
            return Ok(None);
        };
        Ok(Some(Self {
            id: row.get_at(column("id"))?,
            task_id: row.get_at(column("task_id"))?,
            message_id: row.get_at(column("message_id"))?,
            owner_id,
            device_id,
        }))
    }
}

fn identity(executor: &str, namespace: &str) -> Option<(i64, String)> {
    let device_id = executor.strip_prefix("device-")?;
    let owner = namespace.strip_prefix("user-")?.parse().ok()?;
    Some((owner, device_id.to_owned()))
}

async fn check_devices(state: &AppState, context: &JobContext) -> Result<Value> {
    let rows = state
        .task_store
        .scan_maintenance_subtasks(&MaintenanceScan::RunningDevices)
        .await?;
    let mut failed = 0;
    for row in rows {
        if context.cancellation.is_cancelled() {
            anyhow::bail!("device heartbeat monitor cancelled");
        }
        let Some(candidate) = Candidate::from_row(&row)? else {
            continue;
        };
        // The source settles each candidate independently: one device whose
        // online-state read or terminal write fails must not abort the sweep
        // for the remaining candidates.
        match settle(state, &candidate).await {
            Ok(true) => failed += 1,
            Ok(false) => {}
            Err(error) => tracing::error!(
                %error,
                task_id = candidate.task_id,
                subtask_id = candidate.id,
                "device heartbeat timeout settlement failed"
            ),
        }
    }
    Ok(json!({"failed":failed}))
}

async fn settle(state: &AppState, candidate: &Candidate) -> Result<bool> {
    let online = crate::device_online_state::read_online_state::<Value>(
        state.redis.as_ref(),
        candidate.owner_id,
        &candidate.device_id,
    )
    .await
    .map_err(|_| anyhow::anyhow!("failed to read authoritative device online state"))?;
    if online.is_some() {
        return Ok(false);
    }
    emit_timeout(state, candidate).await
}

async fn emit_timeout(state: &AppState, candidate: &Candidate) -> Result<bool> {
    use crate::internal_callback::{
        completion, emitter,
        event::{EventType, ExecutionEvent},
    };
    let redis = state
        .redis
        .as_ref()
        .context("device timeout requires Redis event delivery")?;
    let tables = state.task_store.table_templates();
    let completion = completion::Completion {
        app: Some(state),
        mysql: &state.mysql,
        redis,
        tables: completion::Tables {
            tasks: tables.tasks,
            subtasks: tables.subtasks,
        },
        executor_manager: &state.executor_manager,
    };
    let mut event = ExecutionEvent::new(EventType::Error, candidate.task_id, candidate.id);
    event.message_id = Some(candidate.message_id);
    event.error = Some("Device connection lost".to_owned());
    event.status = "FAILED".to_owned();
    let attempt = completion::DeviceAttempt {
        owner_id: candidate.owner_id,
        name: &format!("device-{}", candidate.device_id),
        namespace: &format!("user-{}", candidate.owner_id),
    };
    let Some(committed) = completion::complete_device_timeout(
        &completion,
        candidate.task_id,
        candidate.id,
        &attempt,
        "Device connection lost (heartbeat timeout)",
    )
    .await?
    else {
        return Ok(false);
    };
    emitter::emit_terminal_frames(
        redis,
        &event,
        committed.user_id,
        &committed.result.unwrap_or_else(|| json!({})),
        None,
    )
    .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_candidates_use_the_owner_namespace_without_accepting_cloud_executors() {
        assert_eq!(
            identity("device-desktop-1", "user-42"),
            Some((42, "desktop-1".to_owned()))
        );
        assert!(identity("executor-1", "user-42").is_none());
        assert!(identity("device-desktop-1", "default").is_none());
        assert!(identity("device-desktop-1", "user-broken").is_none());
    }
}
