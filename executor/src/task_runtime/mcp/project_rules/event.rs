// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Native eventConfig is replaced as a whole. Carry existing filters through
//! compatible edits without turning an omitted filter into unrestricted access.

use super::*;
use serde_json::Map;

const COMPLETED: &str = "change_request.checks_completed";
const FAILED: &str = "change_request.checks_failed";
const CONFLICT: &str = "change_request.merge_conflict";
const ALIASES: &[(&str, &str)] = &[
    ("execution_target", "executionTarget"),
    ("subscription_id", "subscriptionId"),
    ("target_branches", "targetBranches"),
    ("require_head_match", "requireHeadMatch"),
];

pub(super) fn field<'a>(config: &'a Value, key: &str) -> &'a Value {
    config
        .get(key)
        .filter(|value| !value.is_null())
        .or_else(|| {
            ALIASES
                .iter()
                .find_map(|&(name, alias)| (key == name).then(|| &config[alias]))
        })
        .unwrap_or(&Value::Null)
}

pub(super) fn exact(event: &str, config: &Value) -> bool {
    event == COMPLETED
        || matches!(event, FAILED | CONFLICT) && field(config, "require_head_match") == true
}

fn allows(event: &str, key: &str, backend: bool) -> bool {
    match key {
        "execution_target" => true,
        "require_head_match" => matches!(event, COMPLETED | FAILED | CONFLICT),
        "excluded_check_apps" => matches!(event, COMPLETED | FAILED),
        "subscription_id" | "repositories" | "target_branches" => {
            event.starts_with("change_request.")
        }
        "feedback_handoff" => backend && event == "task.created",
        "sources" | "priorities" | "tags" => backend || event.starts_with("task."),
        "statuses" | "transition" => event == "task.status_changed",
        _ => false,
    }
}

fn previous(event: &str, old: &Value, backend: bool) -> Map<String, Value> {
    let prior = old["eventType"].as_str().unwrap_or_default();
    if old["triggerType"] != "event" || prior.split('.').next() != event.split('.').next() {
        return Map::new();
    }
    let mut fields = old["eventConfig"].as_object().cloned().unwrap_or_default();
    fields.remove("feedback_handoff_grant");
    for &(key, alias) in ALIASES {
        if let Some(value) = fields.remove(alias) {
            if fields.get(key).is_none_or(Value::is_null) {
                fields.insert(key.into(), value);
            }
        }
    }
    if prior != event {
        fields.retain(|key, _| allows(event, key, backend));
        // Only creation recognizes "local". Preserve the originating board
        // when inheriting filters, before applying any explicit replacement.
        if prior == "task.created" && matches!(event, "task.tag_added" | "task.status_changed") {
            if let Some(Value::Array(sources)) = fields.get_mut("sources") {
                let mut native = false;
                sources.retain_mut(|source| {
                    if source == "local" {
                        *source = json!("wework");
                    }
                    source != "wework" || !std::mem::replace(&mut native, true)
                });
            }
        }
    }
    fields
}

fn set_target(event: &str, config: &mut Value, patch: &Value) -> Result<(), String> {
    let requested = patch.get("execution_target");
    if event.starts_with("task.") {
        if requested.is_some_and(|value| value != "existing_issue") {
            return Err(format!("{event} requires existing_issue"));
        }
        config["execution_target"] = json!("existing_issue");
        return Ok(());
    }
    if !event.starts_with("change_request.") {
        return Err(format!("Unsupported event type: {event}"));
    }
    // Check the merged scope so an old, unsatisfiable filter must be cleared
    // explicitly, including when switching between PR event types.
    for key in ["priorities", "tags"] {
        if !config[key].is_null() && !config[key].as_array().is_some_and(Vec::is_empty) {
            return Err(format!(
                "PR events do not carry {key}. Clear event_config.{key} with []"
            ));
        }
    }
    if !config["subscription_id"]
        .as_str()
        .is_some_and(|id| !id.trim().is_empty())
    {
        return Err("PR events require event_config.subscription_id".into());
    }
    if event == COMPLETED {
        if patch["require_head_match"] == false {
            return Err("checks_completed requires an exact commit".into());
        }
        config["require_head_match"] = json!(true);
    }
    if exact(event, config) {
        if requested.is_some_and(|target| target != "continue_binding") {
            return Err("Exact commit checks require continue_binding".into());
        }
        config["execution_target"] = json!("continue_binding");
    } else if config["execution_target"].is_null() {
        config["execution_target"] = json!("create_issue");
    } else if !matches!(
        config["execution_target"].as_str(),
        Some("create_issue" | "continue_binding")
    ) {
        return Err("PR events require create_issue or continue_binding".into());
    }
    Ok(())
}

pub(super) fn merge(
    event: &str,
    config: &Value,
    old: &Value,
    backend: bool,
) -> Result<Value, String> {
    if !backend && event.starts_with("change_request.") {
        return Err("PR events require a Backend project".into());
    }
    let mut fields = previous(event, old, backend);
    for (key, value) in config.as_object().into_iter().flatten() {
        if !allows(event, key, backend) {
            return Err(format!("{key} does not apply to {event} in this project"));
        }
        // Native rule validators require a non-empty list when the key is present.
        if key == "statuses" && value.as_array().is_some_and(Vec::is_empty) {
            if old.is_null() {
                return Err("Omit statuses when creating a rule without a status filter".into());
            }
            fields.remove(key);
            continue;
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
    let mut result = Value::Object(fields);
    set_target(event, &mut result, config)?;
    if event == "task.tag_added"
        && !result["tags"]
            .as_array()
            .is_some_and(|tags| !tags.is_empty())
    {
        return Err("task.tag_added requires event_config.tags".into());
    }
    Ok(result)
}
