// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request aliases and explicit-null PATCH semantics.
use super::{ApiResult, FastApiError, Value, json};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    #[serde(skip_serializing_if = "Option::is_none")]
    execution_policy: Option<Execution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<Model>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recovery_from_environment_id: Option<String>,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Execution {
    mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    environment_id: Option<String>,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Model {
    runtime: String,
    provider: String,
    model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cloud_model: Option<Cloud>,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cloud {
    name: String,
    r#type: String,
    namespace: String,
    resource_user_id: u64,
}
impl Selection {
    fn valid(&self) -> bool {
        let id =
            |s: &str| !s.is_empty() && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit());
        self.recovery_from_environment_id.as_deref().is_none_or(id)
            && self.execution_policy.as_ref().is_none_or(|p| {
                matches!(p.mode.as_str(), "fixed" | "project_pool" | "user_select")
                    && (p.mode == "fixed") == p.environment_id.is_some()
                    && p.environment_id.as_deref().is_none_or(id)
            })
            && self.model.as_ref().is_none_or(|m| {
                matches!(m.runtime.as_str(), "codex" | "claude_code" | "acp")
                    && !(m.runtime == "acp" && m.source.as_deref() == Some("cloud"))
                    && (1..=200).contains(&m.provider.chars().count())
                    && (1..=255).contains(&m.model_id.chars().count())
                    && matches!(m.source.as_deref(), None | Some("native" | "cloud"))
                    && (m.source.as_deref() == Some("cloud")) == m.cloud_model.is_some()
                    && m.cloud_model.as_ref().is_none_or(|c| {
                        matches!(c.r#type.as_str(), "public" | "user" | "group")
                            && [&c.name, &c.namespace]
                                .iter()
                                .all(|s| (1..=255).contains(&s.chars().count()))
                    })
            })
    }
}

pub(super) fn selection_view(value: &Value) -> Value {
    if !value.is_object() {
        return Value::Null;
    }
    let mut out = json!({"execution_policy":value["execution_policy"],"model":value["model"],"recovery_from_environment_id":value["recovery_from_environment_id"]});
    if let Some(policy) = out["execution_policy"].as_object_mut() {
        policy.entry("environment_id").or_insert(Value::Null);
    }
    if let Some(model) = out["model"].as_object_mut() {
        for f in ["cloud_model", "source"] {
            model.entry(f).or_insert(Value::Null);
        }
    }
    out
}

fn error(name: &str, kind: &str, msg: &str, value: &Value) -> FastApiError {
    let loc = if name.is_empty() {
        json!(["body"])
    } else {
        json!(["body", name])
    };
    FastApiError::request_validation(json!([{"type":kind,"loc":loc,"msg":msg,"input":value}]))
}

const ALIASES: &[(&str, &str)] = &[
    ("triggerType", "trigger_type"),
    ("eventType", "event_type"),
    ("eventConfig", "event_config"),
    ("cronExpression", "cron_expression"),
    ("workdayOnly", "workday_only"),
    ("runnerSelection", "runner_selection"),
    ("executionDeviceId", "execution_device_id"),
    ("targetKind", "target_kind"),
    ("targetId", "target_id"),
];
fn validate_fields(out: &Value, create: bool) -> ApiResult<()> {
    for (key, min, max) in [
        ("name", 1, 255),
        ("prompt", 1, 100000),
        ("targetId", 1, 128),
        ("executionDeviceId", 0, 100),
        ("cronExpression", 1, 100),
        ("timezone", 1, 64),
    ] {
        if let Some(raw) = out.get(key).filter(|v| {
            !v.is_null() || create && !matches!(key, "executionDeviceId" | "cronExpression")
        }) {
            let n = raw
                .as_str()
                .ok_or_else(|| error(key, "string_type", "Input should be a valid string", raw))?
                .chars()
                .count();
            if n < min {
                return Err(error(
                    key,
                    "string_too_short",
                    "String should have at least 1 character",
                    raw,
                ));
            }
            if n > max {
                return Err(error(
                    key,
                    "string_too_long",
                    &format!("String should have at most {max} characters"),
                    raw,
                ));
            }
        }
    }
    for (key, choices) in [
        ("targetKind", &["human", "agent", "collaboration_group"][..]),
        ("triggerType", &["event", "manual", "schedule", "workflow"]),
        (
            "eventType",
            &[
                "task.created",
                "task.tag_added",
                "task.status_changed",
                "change_request.checks_failed",
                "change_request.checks_completed",
                "change_request.merge_conflict",
                "change_request.review_submitted",
                "change_request.comment_created",
                "document.changed",
            ],
        ),
    ] {
        if let Some(raw) = out
            .get(key)
            .filter(|v| !v.is_null() || create && key != "eventType")
            && !raw.as_str().is_some_and(|s| choices.contains(&s))
        {
            return Err(error(
                key,
                "literal_error",
                &format!("Input should be '{}'", choices.join("', '")),
                raw,
            ));
        }
    }
    if let Some(raw) = out
        .get("eventConfig")
        .filter(|v| !v.is_object() && (create || !v.is_null()))
    {
        return Err(error(
            "eventConfig",
            "dict_type",
            "Input should be a valid dictionary",
            raw,
        ));
    }
    Ok(())
}
pub(super) fn parse(body: &Value, create: bool) -> ApiResult<Value> {
    let Some(input) = body.as_object() else {
        return Err(error(
            "",
            "model_attributes_type",
            "Input should be a valid dictionary or object to extract fields from",
            body,
        ));
    };
    let mut out = json!({});
    for (key, value) in input {
        let field = ALIASES
            .iter()
            .find_map(|(camel, snake)| (key == camel || key == snake).then_some(*camel))
            .unwrap_or(key);
        let supported = matches!(field, "name" | "prompt" | "timezone" | "enabled")
            || field == "version" && !create
            || ALIASES.iter().any(|(name, _)| field == *name);
        if !supported || out.get(field).is_some() {
            return Err(error(
                key,
                "extra_forbidden",
                "Extra inputs are not permitted",
                value,
            ));
        }
        out[field] = value.clone();
    }
    let required: &[&str] = if create {
        &["name", "prompt", "targetKind", "targetId"]
    } else {
        &["version"]
    };
    for &key in required {
        if out.get(key).is_none() {
            return Err(error(key, "missing", "Field required", body));
        }
    }
    if !create {
        let version = out["version"]
            .as_i64()
            .or_else(|| out["version"].as_str()?.trim().parse().ok())
            .or_else(|| out["version"].as_bool().map(i64::from))
            .or_else(|| {
                let n = out["version"].as_f64()?;
                (n.fract() == 0. && n.abs() < i64::MAX as f64).then_some(n as i64)
            })
            .ok_or_else(|| {
                error(
                    "version",
                    "int_type",
                    "Input should be a valid integer",
                    &out["version"],
                )
            })?;
        if version < 1 {
            return Err(error(
                "version",
                "greater_than_equal",
                "Input should be greater than or equal to 1",
                &out["version"],
            ));
        }
        out["version"] = json!(version);
    }
    validate_fields(&out, create)?;
    for key in ["enabled", "workdayOnly"] {
        if let Some(raw) = out
            .get(key)
            .filter(|v| !v.is_boolean() && (create || !v.is_null()))
        {
            let parsed = if key == "enabled" {
                match raw.as_str().map(str::to_lowercase).as_deref() {
                    Some("1" | "on" | "true" | "t" | "y" | "yes") => Some(true),
                    Some("0" | "off" | "false" | "f" | "n" | "no") => Some(false),
                    _ => raw.as_i64().filter(|n| matches!(n, 0 | 1)).map(|v| v == 1),
                }
            } else {
                None
            };
            out[key] = json!(parsed.ok_or_else(|| error(
                key,
                "bool_type",
                "Input should be a valid boolean",
                raw
            ))?);
        }
    }
    if !out["runnerSelection"].is_null() {
        let raw = &out["runnerSelection"];
        let selection = serde_json::from_value::<Selection>(raw.clone())
            .ok()
            .filter(Selection::valid)
            .ok_or_else(|| {
                error(
                    "runnerSelection",
                    "value_error",
                    "Invalid runner selection",
                    raw,
                )
            })?;
        out["runnerSelection"] = json!(selection);
    }
    if out.get("targetKind").is_some() != out.get("targetId").is_some() {
        return Err(error(
            "",
            "value_error",
            "Value error, target_kind and target_id must be changed together",
            body,
        ));
    }
    if out["targetKind"] == "human" && super::text(&out["executionDeviceId"]).is_some() {
        return Err(error(
            "",
            "value_error",
            "Value error, human targets do not use an execution device",
            body,
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn acp_accepts_local_models_only() {
        let mut patch = json!({"version":1.0, "runnerSelection":{"model":{
            "runtime":"acp", "provider":"local", "model_id":"test"
        }}});
        assert_eq!(parse(&patch, false).unwrap()["version"], 1);
        let model = &mut patch["runnerSelection"]["model"];
        model["source"] = json!("cloud");
        model["cloud_model"] =
            json!({"name":"test","type":"public","namespace":"default","resource_user_id":0});
        assert!(parse(&patch, false).is_err());
    }

    #[test]
    fn missing_and_null_patch_keys_are_distinct() {
        let input = parse(&json!({"version":1,"execution_device_id":null}), false).unwrap();
        assert!(input.get("executionDeviceId").is_some_and(Value::is_null));
        assert!(input.get("runnerSelection").is_none());
        assert!(parse(&json!({"version":1,"targetKind":"agent"}), false).is_err());
        assert!(parse(&json!({"version":1,"workdayOnly":0}), false).is_err());
        assert!(parse(&json!({"version":1,"foo":true}), false).is_err());
    }
}
