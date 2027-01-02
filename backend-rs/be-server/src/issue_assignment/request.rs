// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use serde::Deserialize;
use serde_json::{Value, json};

use crate::http_compat::FastApiError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum AssigneeType {
    User,
    Agent,
    Team,
    Group,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Trigger {
    #[default]
    Manual,
    Rule,
    Workflow,
    Automation,
    Mention,
}

impl Trigger {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Rule => "rule",
            Self::Workflow => "workflow",
            Self::Automation => "automation",
            Self::Mention => "mention",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Position {
    #[serde(rename = "beforeItemId", alias = "before_item_id")]
    pub(super) before_item_id: Option<String>,
}

/// Wire model for `LoopItemAssign`. The project endpoint sets `notify_self`
/// to `notify_assignee`, so this handler never consults the caller's value.
#[derive(Debug, Deserialize)]
pub(super) struct AssignmentInput {
    /// Only a signed-in user can explicitly replace a stalled group leader.
    #[serde(skip)]
    pub(super) resume_dispatch_id: Option<String>,
    /// Set only by the combined PATCH writer. Clients cannot bypass status handling.
    #[serde(skip)]
    pub(super) preserve_status: bool,
    #[serde(alias = "runnerSelection")]
    pub(super) runner_selection: Option<Value>,
    #[serde(default = "notify_by_default", alias = "notifyAssignee")]
    pub(super) notify_assignee: bool,
    #[serde(default)]
    pub(super) redeliver: bool,
    pub(super) position: Option<Position>,
    pub(super) version: i64,
    #[serde(alias = "assigneeType")]
    pub(super) assignee_type: AssigneeType,
    #[serde(alias = "assigneeId")]
    pub(super) assignee_id: String,
    #[serde(alias = "workflowStep")]
    pub(super) workflow_step: Option<String>,
    #[serde(default)]
    pub(super) trigger: Trigger,
}

fn notify_by_default() -> bool {
    true
}

fn field_error(field: &str, error_type: &str, message: &str, value: &Value) -> FastApiError {
    FastApiError::request_validation([json!({
        "type": error_type, "loc": ["body", field], "msg": message, "input": value,
    })])
}

impl AssignmentInput {
    // A new direct assignment can replace the creator's default without changing users.
    pub(super) fn wake_assistant(&self, created: bool, changed: bool) -> bool {
        self.notify_assignee && created && (changed || self.direct_user())
    }

    pub(super) fn direct_user(&self) -> bool {
        self.assignee_type == AssigneeType::User
            && self
                .workflow_step
                .as_deref()
                .unwrap_or_default()
                .trim()
                .is_empty()
    }

    pub(super) fn parse(body: Value) -> Result<Self, FastApiError> {
        let mut input: Self = serde_json::from_value(body.clone()).map_err(|error| {
            FastApiError::request_validation([json!({
                "type": "value_error", "loc": ["body"], "msg": error.to_string(),
                "input": body,
            })])
        })?;
        if let Some(selection) = input.runner_selection.as_mut() {
            let field = if body.get("runnerSelection").is_some() {
                "runnerSelection"
            } else {
                "runner_selection"
            };
            wegent_project_coordination::cloud_projects::normalize_runner_selection(
                selection, field,
            )?;
        }
        if input.version < 1 {
            return Err(field_error(
                "version",
                "greater_than_equal",
                "Input should be greater than or equal to 1",
                &json!(input.version),
            ));
        }
        match input.assignee_id.chars().count() {
            0 => {
                return Err(field_error(
                    "assigneeId",
                    "string_too_short",
                    "String should have at least 1 character",
                    &json!(input.assignee_id),
                ));
            }
            1..=128 => {}
            _ => {
                return Err(field_error(
                    "assigneeId",
                    "string_too_long",
                    "String should have at most 128 characters",
                    &json!(input.assignee_id),
                ));
            }
        }
        if let Some(step) = input.workflow_step.as_ref()
            && step.chars().count() > 128
        {
            return Err(field_error(
                "workflowStep",
                "string_too_long",
                "String should have at most 128 characters",
                &json!(step),
            ));
        }
        if let Some(position) = &input.position
            && let Some(anchor) = &position.before_item_id
            && anchor.chars().count() > 64
        {
            return Err(FastApiError::request_validation([json!({
                "type": "string_too_long", "loc": ["body", "position", "beforeItemId"],
                "msg": "String should have at most 64 characters", "input": anchor,
                "ctx": {"max_length": 64}
            })]));
        }
        if input.redeliver
            && (input.assignee_type != AssigneeType::User
                || !input.notify_assignee
                || input
                    .workflow_step
                    .as_ref()
                    .is_some_and(|step| !step.is_empty())
                || input.position.is_some()
                || input.trigger != Trigger::Manual)
        {
            return Err(FastApiError::request_validation([json!({
                "type":"value_error", "loc":["body"], "input":body,
                "msg":"Value error, Redelivery requires a manual direct human assignment",
                "ctx":{"error":{}}
            })]));
        }
        Ok(input)
    }
}

#[cfg(test)]
mod tests {
    use super::{AssigneeType, AssignmentInput, Trigger};
    use serde_json::json;

    #[test]
    fn accepts_camel_and_snake_names_and_defaults_to_notifying() {
        let input = AssignmentInput::parse(json!({
            "version": 3,
            "assigneeType": "user",
            "assignee_id": "52",
            "notify_self": false,
        }))
        .expect("valid human assignment");
        assert_eq!(input.assignee_type, AssigneeType::User);
        assert_eq!(input.trigger, Trigger::Manual);
        assert!(input.notify_assignee);
        assert!(!input.redeliver);
    }

    #[test]
    fn explicit_assignment_replacing_default_wakes_once_even_for_same_owner() {
        let mut input = AssignmentInput::parse(json!({
            "version": 1, "assignee_type": "user", "assignee_id": "7"
        }))
        .unwrap();
        assert!(input.wake_assistant(true, false));
        assert!(!input.wake_assistant(false, false));
        input.notify_assignee = false;
        assert!(!input.wake_assistant(true, false));
    }

    #[test]
    fn validates_both_selection_aliases_and_drops_null_defaults() {
        for key in ["runnerSelection", "runner_selection"] {
            let mut body = json!({"version":1,"assigneeType":"agent","assigneeId":"a"});
            body[key] =
                json!({"execution_policy":{"mode":"fixed","environment_id":"3"},"model":null});
            let request = AssignmentInput::parse(body.clone()).unwrap();
            assert_eq!(
                request.runner_selection.unwrap(),
                json!({"execution_policy":{"mode":"fixed","environment_id":"3"}})
            );
            body[key] = json!({"unknown":null});
            let error = AssignmentInput::parse(body).unwrap_err();
            assert_eq!(
                error.body_json()["errors"][0]["loc"],
                json!(["body", key, "unknown"])
            );
        }
    }

    #[test]
    fn redelivery_requires_a_notified_manual_direct_human_assignment() {
        let base = json!({
            "version": 3, "assigneeType": "user", "assigneeId": "52", "redeliver": true
        });
        assert!(AssignmentInput::parse(base.clone()).is_ok());
        for (name, value) in [
            ("assigneeType", json!("agent")),
            ("workflowStep", json!("review")),
            ("notifyAssignee", json!(false)),
            ("trigger", json!("automation")),
            ("position", json!({"beforeItemId": null})),
        ] {
            let mut invalid = base.clone();
            invalid[name] = value;
            assert!(AssignmentInput::parse(invalid).is_err(), "{name}");
        }
    }
}
