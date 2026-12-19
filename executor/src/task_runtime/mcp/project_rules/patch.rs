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

fn edits_trigger(rule: &Value) -> bool {
    [
        "trigger_type",
        "event_type",
        "event_config",
        "cron_expression",
        "workday_only",
    ]
    .iter()
    .any(|key| rule.get(key).is_some())
}

fn edits_target(rule: &Value) -> bool {
    ["target_kind", "target_id", "assignment_id"]
        .iter()
        .any(|key| rule.get(key).is_some())
}

pub(super) fn needs_current(rule: &Value) -> bool {
    rule["enabled"] == true || edits_trigger(rule) || edits_target(rule)
}

pub(super) fn write_body(
    args: &Value,
    current: Option<&Value>,
    assignments: Option<&Assignments>,
) -> Result<Value, String> {
    let rule = &args["rule"];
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
    if creating || edits_trigger(rule) {
        set_trigger(
            &mut body,
            rule,
            old,
            args["space"]["project_store"] == "backend",
        )?;
    }
    if creating || edits_target(rule) {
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
            .resolve(
                kind,
                id,
                Some(string_argument(rule, "assignment_id").map_err(|e| e.to_string())?),
            )?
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

fn set_schedule(body: &mut Value, rule: &Value, old: &Value) -> Result<(), String> {
    let config = &rule["event_config"];
    let keep_legacy_scope = old["triggerType"] == "schedule"
        && event::field(&old["eventConfig"], "execution_target") != "create_issue"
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
    if old["triggerType"] != "schedule" {
        body["eventConfig"] = json!({"execution_target":"create_issue"});
        body["eventType"] = Value::Null;
    } else if config["execution_target"] == "create_issue"
        && event::field(&old["eventConfig"], "execution_target") != "create_issue"
    {
        let mut updated = old["eventConfig"].as_object().cloned().unwrap_or_default();
        updated.remove("executionTarget");
        updated.insert("execution_target".into(), json!("create_issue"));
        body["eventConfig"] = Value::Object(updated);
    }
    Ok(())
}

pub(super) fn set_trigger(
    body: &mut Value,
    rule: &Value,
    old: &Value,
    backend: bool,
) -> Result<(), String> {
    let trigger = rule["trigger_type"]
        .as_str()
        .or_else(|| old["triggerType"].as_str());
    let config = &rule["event_config"];
    match trigger {
        Some("schedule") => set_schedule(body, rule, old),
        Some("event") => {
            if rule.get("cron_expression").is_some() || rule["workday_only"] == true {
                return Err("Event rules cannot use a schedule".into());
            }
            let event = rule["event_type"]
                .as_str()
                .or_else(|| old["eventType"].as_str())
                .ok_or("An event requires event_type")?;
            if old["triggerType"] != "event" {
                body["workdayOnly"] = json!(false);
                body["cronExpression"] = Value::Null;
            }
            if old["eventType"] != event
                || old["triggerType"] != "event"
                || config.as_object().is_some_and(|fields| !fields.is_empty())
            {
                body["eventConfig"] = event::merge(event, config, old, backend)?;
            }
            Ok(())
        }
        _ => Err("Choose an event or schedule trigger".into()),
    }
}
