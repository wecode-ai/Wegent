// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use chrono::{DateTime, Datelike, Duration, NaiveDateTime, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::http_compat::FastApiError;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Definition {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub prompt: String,
    pub schedule: Schedule,
    pub timezone: String,
    pub enabled: bool,
    pub notification_policy: NotificationPolicy,
    pub execution: Execution,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Schedule {
    Cron {
        expression: String,
        #[serde(default, rename = "workdayOnly")]
        workday_only: bool,
    },
    Interval {
        value: u32,
        unit: IntervalUnit,
    },
    OneTime {
        #[serde(rename = "executeAt", alias = "execute_at")]
        execute_at: DateTime<Utc>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum IntervalUnit {
    Minutes,
    Hours,
    Days,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum NotificationPolicy {
    AllRuns,
    AttentionOnly,
    Never,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Execution {
    Independent {
        target: Target,
    },
    ContinueThread {
        target: Target,
        #[serde(rename = "taskId")]
        task_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    pub device_id: String,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub project_id: Option<i64>,
    #[serde(default)]
    pub device_workspace_id: Option<i64>,
    #[serde(default)]
    pub runtime_project_key: Option<String>,
    #[serde(default)]
    pub source_task_id: Option<String>,
    #[serde(default)]
    pub model: Option<Model>,
    #[serde(default)]
    pub initial_goal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Model {
    name: String,
    model_type: ModelType,
    #[serde(default)]
    namespace: Option<String>,
    #[serde(default)]
    resource_user_id: Option<i64>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    speed: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ModelType {
    Runtime,
    Public,
    User,
    Group,
}

impl Execution {
    pub fn target(&self) -> &Target {
        match self {
            Self::Independent { target } | Self::ContinueThread { target, .. } => target,
        }
    }

    pub fn task_id(&self, run_id: i64) -> String {
        match self {
            Self::Independent { .. } => format!("cloud-automation-{run_id}"),
            Self::ContinueThread { task_id, .. } => task_id.clone(),
        }
    }

    pub fn mode(&self) -> &'static str {
        match self {
            Self::Independent { .. } => "independent",
            Self::ContinueThread { .. } => "continue_thread",
        }
    }
}

impl Model {
    pub fn selection(&self) -> Value {
        let mut options = json!({});
        for (key, value) in [
            ("weworkCloudModelNamespace", self.namespace.as_deref()),
            ("runnerModelProvider", self.provider.as_deref()),
            ("reasoning_effort", self.reasoning_effort.as_deref()),
            ("speed", self.speed.as_deref()),
        ] {
            if let Some(value) = value {
                options[key] = json!(value);
            }
        }
        if let Some(owner) = self.resource_user_id {
            options["weworkCloudModelResourceUserId"] = json!(owner.to_string());
        }
        json!({"modelName":self.name,"modelType":self.model_type,"options":options})
    }
}

impl Definition {
    pub fn validate(&self) -> Result<(), FastApiError> {
        let target = self.execution.target();
        if self.name.trim().is_empty()
            || self.name.chars().count() > 200
            || self.prompt.trim().is_empty()
            || self.prompt.len() > 65_536
            || self.description.len() > 16_384
            || target.device_id.trim().is_empty()
            || target.device_id.len() > 255
            || target.project_id.is_some_and(|id| id <= 0)
            || target
                .device_workspace_id
                .is_some_and(|id| id <= 0 || target.project_id.is_none())
            || target
                .workspace_path
                .as_ref()
                .is_some_and(|v| v.len() > 4096)
            || matches!(&self.execution, Execution::ContinueThread { task_id, .. } if task_id.trim().is_empty() || task_id.len() > 255)
            || self.timezone.parse::<Tz>().is_err()
        {
            return Err(invalid("Invalid cloud automation definition"));
        }
        self.schedule.validate(&self.timezone).map_err(invalid)
    }
}

impl Schedule {
    fn validate(&self, timezone: &str) -> Result<(), &'static str> {
        match self {
            Self::Cron { expression, .. } => cron_trigger(expression, timezone)
                .validate()
                .map_err(|_| "Invalid cron expression"),
            Self::Interval { value: 0, .. } => Err("Interval must be positive"),
            Self::OneTime { execute_at } if !(1000..=9999).contains(&execute_at.year()) => {
                Err("The next occurrence exceeds the database date range")
            }
            _ => Ok(()),
        }
    }

    pub fn next(
        &self,
        now: NaiveDateTime,
        timezone: &str,
        fired: bool,
    ) -> Result<Option<NaiveDateTime>, &'static str> {
        let next = self.next_occurrence(now, timezone, fired)?;
        if next.is_some_and(|date| !(1000..=9999).contains(&date.year())) {
            return Err("The next occurrence exceeds the database date range");
        }
        Ok(next)
    }

    fn next_occurrence(
        &self,
        now: NaiveDateTime,
        timezone: &str,
        fired: bool,
    ) -> Result<Option<NaiveDateTime>, &'static str> {
        match self {
            Self::OneTime { execute_at } => Ok((!fired).then(|| execute_at.naive_utc())),
            Self::Interval { value, unit } => {
                let value = i64::from(*value);
                if value == 0 {
                    return Err("Interval must be positive");
                }
                let elapsed = match unit {
                    IntervalUnit::Minutes => Duration::minutes(value),
                    IntervalUnit::Hours => Duration::hours(value),
                    IntervalUnit::Days => Duration::days(value),
                };
                now.checked_add_signed(elapsed)
                    .map(Some)
                    .ok_or("Interval exceeds supported dates")
            }
            Self::Cron {
                expression,
                workday_only,
            } => {
                let zone: Tz = timezone.parse().map_err(|_| "Invalid timezone")?;
                let shanghai: Tz = chrono_tz::Asia::Shanghai;
                let trigger = cron_trigger(expression, zone.name());
                let mut cursor = now;
                for _ in 0..370 {
                    let next = trigger
                        .next_after(cursor.and_utc().timestamp_millis())
                        .ok()
                        .flatten()
                        .and_then(DateTime::from_timestamp_millis)
                        .ok_or("Invalid cron expression or no upcoming occurrence")?
                        .naive_utc();
                    if !workday_only {
                        return Ok(Some(next));
                    }
                    let local = next.and_utc().with_timezone(&shanghai);
                    let working = wegent_protocol::workday_calendar::is_china_workday(
                        &local.date_naive().to_string(),
                        local.weekday().num_days_from_monday(),
                    )
                    .map_err(|_| "Workday calendar unavailable for this date")?;
                    if working {
                        return Ok(Some(next));
                    }
                    let end = local
                        .date_naive()
                        .and_hms_opt(23, 59, 59)
                        .ok_or("Invalid workday date")?;
                    cursor = end - Duration::hours(8);
                }
                Err("No upcoming workday occurrence")
            }
        }
    }
}

fn cron_trigger(expression: &str, timezone: &str) -> brz_schedule::Trigger {
    brz_schedule::Trigger::Cron {
        expression: expression.to_owned(),
        timezone: timezone.to_owned(),
        day_match: brz_schedule::DayMatch::And,
    }
}

pub(super) fn invalid(message: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}
