//! China statutory workday gate shared by the subscription scheduler and worker.
//!
//! Mirrors `shared.utils.workday.is_china_workday` (`Asia/Shanghai` date) and
//! the `spec.trigger.cron.workday_only` checks in
//! `app.tasks.subscription_tasks`.

use chrono::{Datelike, NaiveDateTime};
use serde_json::Value;
use wegent_subscriptions::WorkdayCalendarUnavailable;

/// Classify the China date of a naive UTC instant.
pub(crate) fn is_china_workday(now: NaiveDateTime) -> Result<bool, WorkdayCalendarUnavailable> {
    let china = now.and_utc().with_timezone(&chrono_tz::Asia::Shanghai);
    wegent_protocol::workday_calendar::is_china_workday(
        &china.format("%Y-%m-%d").to_string(),
        china.weekday().num_days_from_monday(),
    )
    .map_err(WorkdayCalendarUnavailable)
}

/// The source's `trigger_type == "cron" and cron.workday_only` guard.
pub(crate) fn cron_workday_only(trigger_type: &str, trigger_config: &Value) -> bool {
    trigger_type == "cron" && trigger_config["workday_only"] == true
}
