// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

const FIELDS: &[(&str, &str)] = &[
    ("name", "name"),
    ("prompt", "prompt"),
    ("enabled", "enabled"),
    ("trigger_type", "triggerType"),
    ("event_type", "eventType"),
    ("cron_expression", "cronExpression"),
    ("timezone", "timezone"),
    ("workday_only", "workdayOnly"),
    ("runner_selection", "runnerSelection"),
];

pub(super) fn needs_current(rule: &Value) -> bool {
    rule["enabled"] == true
        || [
            "trigger_type",
            "event_type",
            "event_config",
            "cron_expression",
            "workday_only",
            "target_kind",
            "target_id",
            "assignment_id",
        ]
        .iter()
        .any(|key| rule.get(key).is_some())
}

pub(super) fn write_body(
    args: &Value,
    current: Option<&Value>,
    assignments: Option<&Assignments>,
) -> Result<Value, String> {
    let rule = &args["rule"];
    if args["space"]["project_store"] != "backend"
        && rule["event_type"]
            .as_str()
            .or_else(|| current?["eventType"].as_str())
            == Some("task.created")
        && rule["event_config"].get("tags").is_some()
    {
        return Err("Filtering task.created by tag requires a Backend project".into());
    }
    if args["space"]["project_store"] != "backend"
        && (rule["event_type"]
            .as_str()
            .is_some_and(|event| event.starts_with("change_request."))
            || rule["event_config"].get("feedback_handoff").is_some())
    {
        return Err("PR events and feedback handoff require a Backend project".into());
    }
    if let Some(handoff) = rule["event_config"]
        .get("feedback_handoff")
        .filter(|item| !item.is_null())
    {
        if handoff["project_id"] == args["space"]["space_id"] {
            return Err("Feedback handoff must target another project".into());
        }
    }
    if !rule.as_object().is_some_and(|fields| !fields.is_empty()) {
        return Err("Provide at least one rule field".into());
    }
    if let Some(policy) = rule["runner_selection"].get("execution_policy") {
        project_team::validate_execution_policy(&args["space"], policy)?;
    }
    let mut body = json!({});
    for &(key, wire) in FIELDS {
        if let Some(value) = rule.get(key) {
            if value.as_str().is_some_and(|value| value.trim().is_empty()) {
                return Err(format!("{key} cannot be blank"));
            }
            body[wire] = value.clone();
        }
    }
    let creating = args.get("expected_version").is_none();
    if creating {
        body["enabled"] = json!(rule["enabled"].as_bool().unwrap_or(true));
        body["timezone"] = json!(rule["timezone"].as_str().unwrap_or("Asia/Shanghai"));
        body["workdayOnly"] = json!(rule["workday_only"] == true);
    } else {
        body["version"] = json!(args["expected_version"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or("A positive expected_version is required")?);
    }
    let old = current.unwrap_or(&Value::Null);
    if creating
        || [
            "trigger_type",
            "event_type",
            "event_config",
            "cron_expression",
            "workday_only",
        ]
        .iter()
        .any(|key| rule.get(key).is_some())
    {
        set_trigger(&mut body, rule, old)?;
    }
    if creating
        || ["target_kind", "target_id", "assignment_id"]
            .iter()
            .any(|key| rule.get(key).is_some())
    {
        set_target(&mut body, rule, old, assignments)?;
    }
    Ok(body)
}

fn set_target(
    body: &mut Value,
    rule: &Value,
    old: &Value,
    assignments: Option<&Assignments>,
) -> Result<(), String> {
    let kind = string_argument(rule, "target_kind").map_err(|e| e.to_string())?;
    let id = string_argument(rule, "target_id").map_err(|e| e.to_string())?;
    let assignment = if selects_roles(rule) {
        assignments
            .ok_or("Project roles are unavailable")?
            .resolve(kind, id, rule["assignment_id"].as_str())?
    } else {
        None
    };
    let (kind, id) = assignment.map_or((kind, id), |id| ("collaboration_group", id));
    // Reposting a target in a native PATCH rebuilds its dispatch configuration.
    // Elide identical bindings and retain the user's runner on a new agent.
    if old["targetKind"] == kind && old["targetId"] == id {
        return Ok(());
    }
    body["targetKind"] = json!(kind);
    body["targetId"] = json!(id);
    if kind == "human" {
        if !body["runnerSelection"].is_null() {
            return Err("Direct human targets do not use runner_selection".into());
        }
        body["executionDeviceId"] = Value::Null;
        body["runnerSelection"] = Value::Null;
    } else if !old.is_null() {
        body["executionDeviceId"] = old["executionDeviceId"].clone();
        if body.get("runnerSelection").is_none() {
            body["runnerSelection"] = old["runnerSelection"].clone();
        }
    }
    Ok(())
}

fn set_trigger(body: &mut Value, rule: &Value, old: &Value) -> Result<(), String> {
    let trigger = rule["trigger_type"]
        .as_str()
        .or_else(|| old["triggerType"].as_str());
    let config = &rule["event_config"];
    match trigger {
        Some("schedule") => {
            let keep_legacy_scope = old["triggerType"] == "schedule"
                && old["eventConfig"]["execution_target"] != "create_issue"
                && old["eventConfig"]["executionTarget"] != "create_issue"
                && config["execution_target"] == "existing_issue";
            if rule.get("event_type").is_some()
                || config
                    .as_object()
                    .is_some_and(|fields| fields.keys().any(|key| key != "execution_target"))
                || config
                    .get("execution_target")
                    .is_some_and(|target| target != "create_issue" && !keep_legacy_scope)
            {
                return Err("A schedule accepts only the create_issue execution target".into());
            }
            if old["triggerType"] != "schedule" && !rule["cron_expression"].is_string() {
                return Err("A schedule requires cron_expression".into());
            }
            if old["triggerType"] != "schedule" || config["execution_target"] == "create_issue" {
                body["eventConfig"] = json!({"execution_target":"create_issue"});
                body["eventType"] = Value::Null;
            }
            Ok(())
        }
        Some("event") => {
            if rule.get("cron_expression").is_some() || rule["workday_only"] == true {
                return Err("Event rules cannot use a schedule".into());
            }
            let event = rule["event_type"]
                .as_str()
                .or_else(|| old["eventType"].as_str())
                .ok_or("An event requires event_type")?;
            body["workdayOnly"] = json!(false);
            body["cronExpression"] = Value::Null;
            if old["eventType"] != event || old["triggerType"] != "event" || !config.is_null() {
                body["eventConfig"] = event_config(event, config, old)?;
            }
            Ok(())
        }
        _ => Err("Choose an event or schedule trigger".into()),
    }
}

fn allows(event: &str, key: &str) -> bool {
    match key {
        "require_head_match" => matches!(
            event,
            "change_request.checks_completed"
                | "change_request.checks_failed"
                | "change_request.merge_conflict"
        ),
        "subscription_id" | "repositories" | "target_branches" => {
            event.starts_with("change_request.")
        }
        "feedback_handoff" => event == "task.created",
        "tags" => matches!(event, "task.created" | "task.tag_added"),
        "statuses" | "transition" => event == "task.status_changed",
        _ => false,
    }
}

fn preserved_config(event: &str, old: &Value) -> serde_json::Map<String, Value> {
    let prior = &old["eventConfig"];
    if old["eventType"] == event {
        let mut fields = prior.as_object().cloned().unwrap_or_default();
        fields.remove("feedback_handoff_grant");
        fields.remove("executionTarget");
        return fields;
    }
    let mut keep = serde_json::Map::new();
    if event.starts_with("change_request.")
        && old["eventType"]
            .as_str()
            .is_some_and(|old| old.starts_with("change_request."))
    {
        for key in [
            "subscription_id",
            "repositories",
            "target_branches",
            "require_head_match",
        ] {
            if let Some(value) = prior.get(key).filter(|_| allows(event, key)) {
                keep.insert(key.into(), value.clone());
            }
        }
    }
    keep
}

fn event_config(event: &str, config: &Value, old: &Value) -> Result<Value, String> {
    let target = if event.starts_with("change_request.") {
        "continue_binding"
    } else {
        "existing_issue"
    };
    if config
        .get("execution_target")
        .is_some_and(|value| value != target)
    {
        return Err(format!("{event} requires {target}"));
    }
    let mut fields = preserved_config(event, old);
    fields.insert("execution_target".into(), json!(target));
    if event == "change_request.checks_completed" {
        fields.insert("require_head_match".into(), json!(true));
    }
    for (key, value) in config.as_object().into_iter().flatten() {
        if key == "execution_target" {
            continue;
        }
        if !allows(event, key) || key == "require_head_match" && value != true {
            return Err(format!("{key} does not apply to {event}"));
        }
        if value.as_array().is_some_and(|values| {
            values
                .iter()
                .any(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
        }) {
            return Err(format!("{key} cannot contain an empty value"));
        }
        fields.insert(key.clone(), value.clone());
    }
    let result = Value::Object(fields);
    if event == "task.tag_added"
        && !result["tags"]
            .as_array()
            .is_some_and(|tags| !tags.is_empty())
    {
        return Err("task.tag_added requires event_config.tags".into());
    }
    if event.starts_with("change_request.")
        && !result["subscription_id"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty())
    {
        return Err("PR events require event_config.subscription_id".into());
    }
    Ok(result)
}
