//! Native Issue execution jobs, independent of optional migrated Celery scans.

use std::{sync::Arc, time::Duration};

use anyhow::Result;
use brz_redis::Redis;
use serde_json::json;

use super::super::{BackgroundJobRegistry, project, with_lock_watchdog};
use crate::AppState;

pub(crate) const SCAN: &str = "wegent.managed_issue.scan";
pub(crate) const EXECUTE: &str = "wegent.managed_issue.execute";

// A successful scan is evidence that a worker for this queue is making progress.
// Expiry restores synchronous pull preparation if that worker stops.
const RECENT_SCAN: &str = "wegent:rs:schedule:v1:managed-issue:last-scan";

fn scanner_disabled() -> bool {
    crate::config::env_or_dotenv("ROBOT_QUEUE_SCHEDULER_ENABLED").is_some_and(|value| {
        matches!(
            value.to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        )
    })
}

pub(super) async fn has_recent_scan(app: &AppState) -> bool {
    if scanner_disabled() || !app.background_jobs.is_enabled(SCAN) {
        return false;
    }
    let Some(redis) = &app.redis else {
        return false;
    };
    matches!(redis.get::<_, String>(RECENT_SCAN).await, Ok(Some(_)))
}

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    app: Arc<AppState>,
    interval: Duration,
) -> Result<()> {
    let scanner = app.clone();
    registry.register(SCAN, move |context, payload| {
        let app = scanner.clone();
        async move {
            if scanner_disabled() {
                return Ok(json!({"status":"skipped","reason":"scheduler_disabled"}));
            }
            if let Some(id) = payload
                .get("execution_id")
                .and_then(serde_json::Value::as_i64)
            {
                super::prepare_and_wake_one(&app, id).await?;
                return Ok(json!({"status":"ok"}));
            }
            Ok(with_lock_watchdog(
                &app.background_jobs,
                &context,
                "wegent:lock:managed_issue_scan",
                Duration::from_secs(120),
                async {
                    super::prepare_queued_assignments(&app).await?;
                    super::managed::prepare(&app).await?;
                    if let Some(redis) = &app.redis {
                        let ttl = interval.saturating_mul(2).as_secs().max(1);
                        if let Err(error) = redis.set_ex(RECENT_SCAN, ttl, "1").await {
                            tracing::warn!(%error, "could not mark successful queue scan");
                        }
                    }
                    Ok(json!({"status":"ok"}))
                },
            )
            .await?
            .unwrap_or_else(
                || json!({"status":"skipped","reason":"lock_held_by_another_instance"}),
            ))
        }
    })?;
    registry.max_failures(SCAN, 1)?;
    registry.fixed_rate(SCAN, interval, false)?;
    registry.start_deadline(SCAN, interval)?;
    registry.register(EXECUTE, move |_, payload| {
        let app = app.clone();
        async move { project::managed::execute(&app, serde_json::from_value(payload)?).await }
    })?;
    Ok(())
}
