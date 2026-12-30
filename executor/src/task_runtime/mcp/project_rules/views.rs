// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

// A rule may contain connector configuration, and a run may contain the full
// triggering payload. Only copy known scalar fields from the native objects.
fn project(source: &Value, fields: &[(&str, &str)]) -> Value {
    let mut output = json!({});
    for &(wire, key) in fields {
        if let Some(value) = source.get(wire).filter(|v| !v.is_object() && !v.is_array()) {
            output[key] = value.clone();
        }
    }
    output
}

pub(super) fn receipt(rule: &Value) -> Value {
    project(
        rule,
        &[
            ("id", "id"),
            ("name", "name"),
            ("version", "version"),
            ("enabled", "enabled"),
            ("nextRunAt", "next_run_at"),
        ],
    )
}

pub(super) fn rules(
    rows: Vec<Value>,
    assignments: Option<&Assignments>,
    local: Option<&LoopItem>,
    args: &Value,
) -> Value {
    let mut result = json!({});
    result["items"] = Value::Array(
        rows.iter()
            .map(|rule| {
                let mut item = project(
                    rule,
                    &[
                        ("id", "id"),
                        ("name", "name"),
                        ("version", "version"),
                        ("projectId", "project_id"),
                        ("enabled", "enabled"),
                        ("triggerType", "trigger_type"),
                        ("eventType", "event_type"),
                        ("cronExpression", "cron_expression"),
                        ("timezone", "timezone"),
                        ("workdayOnly", "workday_only"),
                        ("executionDeviceId", "execution_device_id"),
                        ("targetName", "target_name"),
                        ("nextRunAt", "next_run_at"),
                        ("lastRunAt", "last_run_at"),
                        ("lastRunStatus", "last_run_status"),
                        ("lastFeedbackHandoffStatus", "last_feedback_handoff_status"),
                        ("createdAt", "created_at"),
                        ("updatedAt", "updated_at"),
                    ],
                );
                if args["include_instructions"] == true && rule["prompt"].is_string() {
                    item["prompt"] = rule["prompt"].clone();
                }
                if let Some(project) =
                    local.filter(|_| rule["triggerType"] == "schedule" && rule["enabled"] != false)
                {
                    let key = format!(
                        "{}:{}",
                        rule["id"].as_str().unwrap_or_default(),
                        rule["version"]
                    );
                    item["next_run_at"] = project.metadata["automation_schedule"][&key].clone();
                    item["schedule_error"] =
                        json!(project.metadata["automation_schedule_errors"][&key].is_string());
                }
                item["event_config"] = event_config(&rule["eventConfig"]);
                item["runner_selection"] = runner_selection(&rule["runnerSelection"]);
                set_target(&mut item, rule, assignments);
                item
            })
            .collect(),
    );
    result
}

fn set_target(item: &mut Value, rule: &Value, assignments: Option<&Assignments>) {
    let Some(id) = rule["targetId"].as_str() else {
        return;
    };
    if rule["targetKind"] == "collaboration_group" {
        item["assignment_id"] = json!(id);
        if let Some((kind, leader)) = assignments.and_then(|index| index.leader(id)) {
            item["target_kind"] = json!(kind);
            item["target_id"] = json!(leader);
            if kind == "agent" {
                if let Some(name) = assignments.and_then(|index| {
                    index
                        .agent_name(leader)
                        .or_else(|| index.get(id)?["leader"]["name"].as_str())
                }) {
                    item["target_name"] = json!(name);
                }
            }
        } else {
            item["target_unavailable"] = json!(true);
        }
    } else if matches!(rule["targetKind"].as_str(), Some("agent" | "human")) {
        item["target_kind"] = rule["targetKind"].clone();
        item["target_id"] = json!(id);
    }
}

fn event_config(config: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "execution_target",
        "subscription_id",
        "require_head_match",
        "transition",
    ] {
        let value = event::field(config, key);
        if value.is_string() || value.is_boolean() || value.is_number() {
            result[key] = value.clone();
        }
    }
    if config["feedback_handoff"].is_object() {
        result["feedback_handoff"] = project(
            &config["feedback_handoff"],
            &[
                ("project_id", "project_id"),
                ("automation_id", "automation_id"),
                ("profile", "profile"),
                ("locale", "locale"),
            ],
        );
    }
    for key in [
        "tags",
        "statuses",
        "sources",
        "priorities",
        "repositories",
        "target_branches",
        "excluded_check_apps",
    ] {
        if let Some(values) = event::field(config, key).as_array() {
            result[key] = Value::Array(
                values
                    .iter()
                    .filter(|value| value.is_string())
                    .cloned()
                    .collect(),
            );
        }
    }
    result
}

pub fn runner_selection(selection: &Value) -> Value {
    if !selection.is_object() {
        return Value::Null;
    }
    let mut result = json!({});
    let policy = &selection["execution_policy"];
    if policy.is_object() {
        result["execution_policy"] = project(
            policy,
            &[("mode", "mode"), ("environment_id", "environment_id")],
        );
    }
    let model = &selection["model"];
    if model.is_object() {
        result["model"] = project(
            model,
            &[
                ("runtime", "runtime"),
                ("provider", "provider"),
                ("model_id", "model_id"),
                ("source", "source"),
            ],
        );
        if model["cloud_model"].is_object() {
            result["model"]["cloud_model"] = project(
                &model["cloud_model"],
                &[
                    ("name", "name"),
                    ("type", "type"),
                    ("namespace", "namespace"),
                    ("resource_user_id", "resource_user_id"),
                ],
            );
        }
    }
    result
}

pub(super) fn runs(rows: Vec<Value>) -> Value {
    let mut result = json!({});
    result["items"] = Value::Array(
        rows.iter()
            .map(|run| {
                let mut item = project(
                    run,
                    &[
                        ("id", "id"),
                        ("automationId", "automation_id"),
                        ("projectId", "project_id"),
                        ("trigger", "trigger"),
                        ("status", "status"),
                        ("timezone", "timezone"),
                        ("scheduledFor", "scheduled_for"),
                        ("expiresAt", "expires_at"),
                        ("issueId", "issue_id"),
                        ("taskId", "task_id"),
                        ("backendTaskId", "backend_task_id"),
                        ("deviceId", "device_id"),
                        ("startedAt", "started_at"),
                        ("issueCreatedAt", "issue_created_at"),
                        ("startLatencyMs", "start_latency_ms"),
                        ("feedbackHandoffStatus", "feedback_handoff_status"),
                        ("createdAt", "created_at"),
                        ("updatedAt", "updated_at"),
                        ("completedAt", "completed_at"),
                        ("retryable", "retryable"),
                        ("triggerType", "trigger_type"),
                        ("eventType", "event_type"),
                    ],
                );
                item["has_error"] =
                    json!(run["error"].as_str().is_some_and(|error| !error.is_empty()));
                // Backend runs use taskId for the board Issue. Locally taskId
                // identifies a runtime conversation and issueId is explicit.
                if run.get("issueId").is_none() && run["taskId"].is_string() {
                    item["issue_id"] = run["taskId"].clone();
                }
                item
            })
            .collect(),
    );
    result
}
