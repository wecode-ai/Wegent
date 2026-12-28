// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::http_compat::FastApiError;

#[derive(Debug, Deserialize)]
pub(super) struct Input {
    pub(super) title: String,
    /// Set only by the authenticated coordinator, never by board submissions.
    #[serde(skip)]
    pub(super) planned: bool,
    #[serde(default)]
    pub(super) description: String,
    pub(super) request_id: Option<String>,
    pub(super) workbench_link: Option<Value>,
    #[serde(default)]
    pub(super) require_native_project: bool,
    pub(super) parent_id: Option<String>,
    pub(super) status: Option<String>,
    pub(super) milestone_id: Option<String>,
    pub(super) assignee_user_id: Option<i32>,
    pub(super) assignee_agent_id: Option<String>,
    pub(super) assignee_group_id: Option<String>,
    pub(super) assignee_team_id: Option<i64>,
    pub(super) start_at: Option<String>,
    pub(super) due_at: Option<String>,
    pub(super) workflow: Option<Value>,
    pub(super) runner_selection: Option<Value>,
    pub(super) execution_config: Option<Value>,
    pub(super) automation_rule_id: Option<String>,
    /// The composer needs the Issue ID to finish an interactive assignment.
    #[serde(default)]
    pub(super) assignment_pending: bool,
    #[serde(default)]
    pub(super) personal_task: bool,
    #[serde(default = "yes")]
    pub(super) notify_assignee: bool,
    #[serde(default)]
    pub(super) priority: Priority,
    #[serde(default)]
    pub(super) tags: Vec<String>,
    #[serde(skip)]
    pub(super) repeated_feedback_tag: bool,
    #[serde(skip)]
    pub(super) feedback_report_id: Option<String>,
    #[serde(skip)]
    pub(super) report_only: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Priority {
    #[default]
    None,
    Low,
    Medium,
    High,
    Urgent,
}

impl Priority {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Urgent => "urgent",
        }
    }
}

fn yes() -> bool {
    true
}

impl Input {
    pub(super) fn decode(mut body: Value) -> Result<Self, FastApiError> {
        wegent_protocol::issue_creation::normalize_creation_assignee(&mut body)
            .map_err(|message| validation(&["assignee"], message))?;
        let mut input: Self =
            serde_json::from_value(body).map_err(|error| validation(&[], &error.to_string()))?;
        if !(1..=255).contains(&input.title.chars().count()) {
            return Err(validation(
                &["title"],
                "Title must have 1 to 255 characters",
            ));
        }
        for (name, value, max_len) in [
            ("request_id", input.request_id.as_deref(), 64),
            ("parent_id", input.parent_id.as_deref(), 64),
            ("status", input.status.as_deref(), 32),
            ("milestone_id", input.milestone_id.as_deref(), 64),
            ("assignee_agent_id", input.assignee_agent_id.as_deref(), 64),
            ("assignee_group_id", input.assignee_group_id.as_deref(), 64),
            (
                "automation_rule_id",
                input.automation_rule_id.as_deref(),
                64,
            ),
        ] {
            if value.is_some_and(|value| value.chars().count() > max_len) {
                return Err(validation(&[name], "String exceeds maximum length"));
            }
        }
        if input.request_id.as_deref() == Some("") {
            return Err(validation(
                &["request_id"],
                "String should have at least 1 character",
            ));
        }
        if input.assignee_team_id.is_some_and(|id| id < 1) {
            return Err(validation(
                &["assignee_team_id"],
                "Input should be greater than or equal to 1",
            ));
        }
        if input.assignment_pending && input.personal_task {
            return Err(validation(
                &["assignment_pending"],
                "Personal work already has an assignee",
            ));
        }
        let start = parse_datetime(input.start_at.as_deref(), "start_at")?;
        let due = parse_datetime(input.due_at.as_deref(), "due_at")?;
        if start.zip(due).is_some_and(|(start, due)| start > due) {
            return Err(validation(&[], "start_at cannot be after due_at"));
        }
        input.start_at = start.map(mysql_datetime);
        input.due_at = due.map(mysql_datetime);
        input.repeated_feedback_tag = normalize_tags(&mut input.tags)?;
        if let Some(selection) = input.runner_selection.as_mut() {
            wegent_project_coordination::cloud_projects::normalize_runner_selection(
                selection,
                "runner_selection",
            )?;
        }
        if let Some(config) = &mut input.execution_config {
            super::workflow::normalize_config(config)?;
        }
        if input.workflow.is_some() {
            input.workflow = super::workflow::snapshot(&input, None)?;
        }
        Ok(input)
    }

    pub(super) fn check_provider(&self, provider: Option<&str>) -> Result<(), FastApiError> {
        // An omitted provider is the native board default. Never interpret an
        // unknown provider as native for an explicitly restricted submission.
        if self.require_native_project && !matches!(provider, None | Some("local")) {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "This submission requires a native Issue project",
            ));
        }
        Ok(())
    }

    pub(super) fn is_local_human_assignment(&self) -> bool {
        !self.planned
            && self.assignee_agent_id.is_none()
            && self.assignee_team_id.is_none()
            && self.assignee_group_id.is_none()
    }

    pub(super) fn has_creation_target(&self, definition: Option<&Value>) -> bool {
        // The implicit creator and runner/model preferences are not dispatches.
        self.assignment_pending
            || self.personal_task
            || self.assignee_user_id.is_some()
            || !self.is_local_human_assignment()
            || self
                .workflow
                .as_ref()
                .or_else(|| definition.filter(|_| self.parent_id.is_none()))
                .is_some_and(super::bound_workflow)
    }
}

fn mysql_datetime(value: NaiveDateTime) -> String {
    value.format("%Y-%m-%d %H:%M:%S%.f").to_string()
}

fn parse_datetime(value: Option<&str>, field: &str) -> Result<Option<NaiveDateTime>, FastApiError> {
    value
        .map(parse_issue_datetime)
        .transpose()
        .map_err(|_| validation(&[field], "Input should be a valid datetime"))
}

pub(crate) fn parse_issue_datetime(value: &str) -> Result<NaiveDateTime, chrono::ParseError> {
    // The desktop date picker submits a calendar date. Pydantic
    // interprets that form as midnight, without a local time offset.
    if value.len() == 10
        && let Ok(date) = value.parse::<NaiveDate>()
    {
        return Ok(date.and_time(NaiveTime::MIN));
    }
    value
        .parse::<DateTime<Utc>>()
        .map(|value| value.naive_utc())
        .or_else(|_| value.parse::<NaiveDateTime>())
}

fn validation(fields: &[&str], message: &str) -> FastApiError {
    let location: Vec<_> = std::iter::once("body")
        .chain(fields.iter().copied())
        .collect();
    FastApiError::request_validation(json!([{
        "type": "value_error",
        "loc": location,
        "msg": message,
    }]))
}

fn normalize_tags(tags: &mut Vec<String>) -> Result<bool, FastApiError> {
    let mut normalized = Vec::with_capacity(tags.len().min(20));
    let mut repeated_feedback_tag = false;
    for value in tags.drain(..) {
        let tag = value.trim();
        if tag.is_empty() || normalized.iter().any(|previous: &String| previous == tag) {
            // Ordinary Issue tags are still normalized as a set. Do not let
            // normalization make an ambiguous classification authoritative.
            repeated_feedback_tag |= tag.starts_with("feedback:");
            continue;
        }
        if tag.chars().count() > 32 || normalized.len() == 20 {
            return Err(validation(&["tags"], "Invalid tags"));
        }
        normalized.push(tag.to_owned());
    }
    *tags = normalized;
    Ok(repeated_feedback_tag)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_classification_labels_do_not_become_authoritative_after_normalization() {
        let repeated = Input::decode(json!({"title":"Report","tags":["feedback:area:assistant"," feedback:area:assistant "]})).unwrap();
        assert!(repeated.repeated_feedback_tag);
        assert_eq!(repeated.tags, ["feedback:area:assistant"]);
        let ordinary = Input::decode(
            json!({"title":"Report","tags":["client","client"],"repeated_feedback_tag":true}),
        )
        .unwrap();
        assert!(!ordinary.repeated_feedback_tag);
        assert_eq!(ordinary.tags, ["client"]);
    }

    #[test]
    fn native_only_submissions_reject_provider_changes_and_non_boolean_flags() {
        let restricted =
            Input::decode(json!({"title":"Review","require_native_project":true})).unwrap();
        let normal = Input::decode(json!({"title":"Issue"})).unwrap();
        for provider in ["github", "gitlab", "dingtalk_aitable", "unknown", ""] {
            assert_eq!(
                restricted
                    .check_provider(Some(provider))
                    .unwrap_err()
                    .status(),
                StatusCode::CONFLICT
            );
            normal.check_provider(Some(provider)).unwrap();
        }
        restricted.check_provider(None).unwrap();
        restricted.check_provider(Some("local")).unwrap();
        for flag in [json!("true"), json!(1), Value::Null] {
            assert!(
                Input::decode(json!({"title":"Review","require_native_project":flag})).is_err()
            );
        }
    }

    #[test]
    fn desktop_schedule_dates_use_midnight_and_validate_calendar_order() {
        let issue = Input::decode(json!({
            "title": "Create from desktop",
            "assignee_user_id": 1,
            "start_at": "2028-02-29",
            "due_at": "2028-03-01"
        }))
        .unwrap();
        assert_eq!(issue.start_at.as_deref(), Some("2028-02-29 00:00:00"));
        assert_eq!(issue.due_at.as_deref(), Some("2028-03-01 00:00:00"));
        for due in ["2027-02-29", "2028-02-28"] {
            assert!(
                Input::decode(json!({
                    "title": "Invalid date", "start_at": "2028-02-29", "due_at": due
                }))
                .is_err()
            );
        }
    }

    #[test]
    fn project_child_defaults_to_human_creator_assignment() {
        let input = Input::decode(json!({
            "title": "Child issue",
            "parent_id": "BOARD-1",
            "status": "pending"
        }))
        .unwrap();
        assert!(input.is_local_human_assignment());
        assert_eq!(input.assignee_user_id, None);
        assert!(input.notify_assignee);
        assert_eq!(input.priority.as_str(), "none");
    }

    #[test]
    fn creation_accepts_explicit_assignees_and_rejects_unsupported_selectors() {
        for (id, notify) in [(7, true), (8, true), (8, false)] {
            let input = Input::decode(json!({
                "title":"Assigned", "assignee_type":"user", "assignee_id":id.to_string(),
                "notify_assignee":notify
            }))
            .unwrap();
            assert_eq!(input.assignee_user_id, Some(id));
            assert_eq!(input.notify_assignee, notify);
            assert!(input.has_creation_target(None));
        }
        for mut item in [
            json!({"assignee":{"type":"user","id":"99"}}),
            json!({"assignee_type":"user","assignee_id":"2147483648"}),
            json!({"assignee_type":"agent","assignee_id":"a","assignment_pending":true}),
            json!({"assignee_type":"user","assignee_id":"7","assignee_user_id":8}),
        ] {
            item["title"] = json!("Invalid");
            assert_eq!(
                Input::decode(item).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }

    #[test]
    fn creation_rules_only_apply_without_an_assignment_or_bound_workflow() {
        for mut body in [
            json!({"personal_task": true}),
            json!({"assignee_user_id": 7}),
            json!({"assignee_agent_id": "robot"}),
            json!({"assignment_pending": true}),
            json!({"assignee_group_id": "group"}),
            json!({"assignee_team_id": 9}),
            json!({"workflow": {"stage_mode":"dag"}}),
        ] {
            body["title"] = json!("Explicit");
            assert!(Input::decode(body).unwrap().has_creation_target(None));
        }
        let implicit = Input::decode(json!({
            "title":"Unassigned", "execution_config":{"model":"demo"},
            "runner_selection":{"execution_policy":{"mode":"project_pool"}}
        }))
        .unwrap();
        assert!(!implicit.has_creation_target(None));
        let child = Input::decode(json!({"title":"Child","parent_id":"BOARD-1"})).unwrap();
        let manual = Input::decode(json!({
            "title":"Override", "workflow":{"stage_mode":"none","advancement_policy":"manual"}
        }))
        .unwrap();
        for definition in [
            json!({"stage_mode":"dag"}),
            json!({"nodes":[{"id":"review","name":"Review"}]}),
            json!({"advancement_policy":"ai","ai_automation_rule_id":"manager"}),
        ] {
            assert!(implicit.has_creation_target(Some(&definition)));
            assert!(!child.has_creation_target(Some(&definition)));
            assert!(!manual.has_creation_target(Some(&definition)));
        }
    }

    #[test]
    fn validates_issue_runner_selection_before_assignment() {
        let input = Input::decode(json!({"title":"test","runner_selection":{"execution_policy":{"mode":"project_pool","environment_id":null}}})).unwrap();
        assert_eq!(
            input.runner_selection.unwrap(),
            json!({"execution_policy":{"mode":"project_pool"}})
        );
        assert!(
            Input::decode(json!({"title":"test","runner_selection":{"unknown":null}})).is_err()
        );
    }

    #[test]
    fn issue_execution_configuration_expands_aliases_and_rejects_credentials() {
        let input = Input::decode(json!({
            "title":"test", "execution_config":{
                "model":" demo ", "workspace_binding":{"type":"backend_project","projectId":7}
            }
        }))
        .unwrap();
        let config = input.execution_config.unwrap();
        assert_eq!(config["model"], "demo");
        assert_eq!(config["workspace_binding"]["project_id"], 7);
        assert!(config["model_options"].is_object());
        assert!(
            Input::decode(json!({"title":"test", "execution_config":{
                "project_plugins":[{"config":{"apiKey":"placeholder"}}]
            }}))
            .is_err()
        );
    }

    #[test]
    fn rejects_multiple_assignee_selectors_and_reversed_dates() {
        assert!(
            Input::decode(json!({
                "title": "Child issue", "assignee_user_id": 2, "assignee_group_id": "group"
            }))
            .is_err()
        );
        assert!(
            Input::decode(json!({
                "title": "Child issue",
                "start_at": "2026-01-02T00:00:00Z",
                "due_at": "2026-01-01T23:00:00Z"
            }))
            .is_err()
        );
    }
}
