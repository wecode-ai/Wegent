// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Trigger calculation shared by rule edits and the scheduler.
use anyhow::Result;
use chrono::{Datelike, NaiveDateTime, TimeZone};
use serde_json::{Value, json};
#[derive(Debug)]
pub struct WorkdayCalendarUnavailable(String);

impl std::fmt::Display for WorkdayCalendarUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for WorkdayCalendarUnavailable {}

pub fn workday_only(metadata: &Value) -> Result<bool> {
    match metadata.get("workday_only") {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        _ => anyhow::bail!("workday_only must be a boolean"),
    }
}

pub fn permits_scheduled_run(metadata: &Value, trigger: &str, now: NaiveDateTime) -> Result<bool> {
    if trigger != "scheduled" || !workday_only(metadata)? {
        return Ok(true);
    }
    let china_date = now.and_utc().with_timezone(&chrono_tz::Asia::Shanghai);
    wegent_protocol::workday_calendar::is_china_workday(
        &china_date.format("%Y-%m-%d").to_string(),
        china_date.weekday().num_days_from_monday(),
    )
    .map_err(|error| anyhow::Error::new(WorkdayCalendarUnavailable(error)))
}

pub fn next_occurrence(
    expression: &str,
    timezone: &str,
    now: NaiveDateTime,
    workday_only: bool,
) -> Result<NaiveDateTime> {
    // croniter places optional seconds after weekday; croner places them first.
    let fields: Vec<_> = expression.split_whitespace().collect();
    let expression = match fields.len() {
        6 => format!("{} {}", fields[5], fields[..5].join(" ")),
        7 => format!("{} {} {}", fields[5], fields[..5].join(" "), fields[6]),
        _ => expression.to_owned(),
    };
    let _: chrono_tz::Tz = timezone
        .parse()
        .map_err(|_| anyhow::anyhow!("Unknown timezone"))?;
    let trigger = brz_schedule::Trigger::Cron {
        expression,
        timezone: timezone.into(),
        day_match: brz_schedule::DayMatch::Or,
    };
    let mut reference = now.and_utc().timestamp_millis();
    loop {
        let next = trigger
            .next_after(reference)
            .map_err(|_| anyhow::anyhow!("Invalid cron expression"))?
            .and_then(chrono::DateTime::from_timestamp_millis)
            .ok_or_else(|| anyhow::anyhow!("Cron occurrence is out of range"))?;
        if !workday_only
            || permits_scheduled_run(
                &json!({"workday_only": true}),
                "scheduled",
                next.naive_utc(),
            )?
        {
            return Ok(next.naive_utc());
        }
        let next_day = next
            .with_timezone(&chrono_tz::Asia::Shanghai)
            .date_naive()
            .succ_opt()
            .and_then(|date| date.and_hms_opt(0, 0, 0))
            .and_then(|date| {
                chrono_tz::Asia::Shanghai
                    .from_local_datetime(&date)
                    .single()
            })
            .ok_or_else(|| anyhow::anyhow!("Cron occurrence is out of range"))?;
        reference = next_day.timestamp_millis() - 1;
    }
}
