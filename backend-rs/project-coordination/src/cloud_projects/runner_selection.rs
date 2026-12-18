// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Runner policy validation shared by Agent definitions and Issue assignments.

use super::write_input::integer;
use crate::http_compat::FastApiError;
use serde_json::{Value, json};

pub(super) fn native_shell(runtime: &Value) -> Option<&'static str> {
    match runtime.as_str()? {
        "codex" => Some("Codex"),
        "claude_code" => Some("ClaudeCode"),
        "acp" => Some("ACP"),
        _ => None,
    }
}

fn error(location: &[&str], message: &str, value: &Value) -> FastApiError {
    FastApiError::request_validation(json!([{
        "type":"value_error", "loc":location, "msg":message, "input":value
    }]))
}

fn valid_environment_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        !id.is_empty() && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit())
    })
}

pub(super) fn model_identity(model: &mut Value, location: &[&str]) -> Result<(), FastApiError> {
    if native_shell(&model["runtime"]).is_none()
        || !["provider", "model_id"].iter().all(|k| {
            model[*k].as_str().is_some_and(|s| {
                !s.is_empty() && s.chars().count() <= if *k == "provider" { 200 } else { 255 }
            })
        })
        || !(model["source"].is_null()
            || matches!(model["source"].as_str(), Some("cloud" | "native")))
        || (model["source"] == "cloud") != model["cloud_model"].is_object()
        || model.as_object().is_some_and(|m| {
            m.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "runtime" | "provider" | "model_id" | "source" | "cloud_model"
                )
            })
        })
    {
        return Err(error(location, "Invalid model identity", model));
    }
    if let Some(cloud) = model.get_mut("cloud_model").filter(|v| v.is_object())
        && let Some(id) = integer(&cloud["resource_user_id"])
    {
        cloud["resource_user_id"] = json!(id);
    }
    if let Some(cloud) = model.get("cloud_model").filter(|v| !v.is_null())
        && (!matches!(cloud["type"].as_str(), Some("user" | "public" | "group"))
            || cloud.as_object().is_some_and(|fields| {
                fields.keys().any(|k| {
                    !matches!(
                        k.as_str(),
                        "name" | "namespace" | "type" | "resource_user_id"
                    )
                })
            })
            || !cloud["resource_user_id"].is_u64()
            || !["name", "namespace"].iter().all(|k| {
                cloud[*k]
                    .as_str()
                    .is_some_and(|v| !v.is_empty() && v.chars().count() <= 255)
            }))
    {
        return Err(error(location, "Invalid cloud model", cloud));
    }
    if model["runtime"] == "acp" && model["source"] == "cloud" {
        let message = "ACP instances resolve models on the execution device";
        return Err(FastApiError::request_validation(json!([{
            "type":"value_error","loc":location,
            "msg":format!("Value error, {message}"),"input":model,"ctx":{"error":message}
        }])));
    }
    for name in ["source", "cloud_model"] {
        if model.get(name).is_none() {
            model[name] = Value::Null;
        }
    }

    Ok(())
}

pub(super) fn policy(value: &mut Value, execution: bool) -> Result<(), FastApiError> {
    let field = if execution {
        "executionPolicy"
    } else {
        "modelPolicy"
    };
    validate_policy(value, execution, &["body", field])
}

fn validate_policy(
    value: &mut Value,
    execution: bool,
    location: &[&str],
) -> Result<(), FastApiError> {
    let key = if execution { "environment_id" } else { "model" };
    let mode = value["mode"].as_str().unwrap_or_default();
    if !(matches!(mode, "fixed" | "user_select") || execution && mode == "project_pool")
        || (mode == "fixed") == value[key].is_null()
        || value
            .as_object()
            .is_some_and(|fields| fields.keys().any(|k| k != "mode" && k != key))
    {
        return Err(error(location, "Invalid policy", value));
    }
    if mode != "fixed" {
        value[key] = Value::Null;
    } else if execution {
        if !valid_environment_id(&value[key]) {
            return Err(error(location, "Invalid environment", value));
        }
    } else {
        model_identity(&mut value[key], &["body", "modelPolicy", "model"])?;
    }
    Ok(())
}

/// Equivalent to RunnerSelection.model_dump(exclude_none=True). Stored Agent
/// policies retain their null defaults, while an individual selection omits them.
pub fn normalize_runner_selection(selection: &mut Value, field: &str) -> Result<(), FastApiError> {
    let Some(fields) = selection.as_object_mut() else {
        return Err(error(
            &["body", field],
            "Input should be a valid dictionary",
            selection,
        ));
    };
    for (key, value) in fields.iter_mut() {
        let loc = ["body", field, key.as_str()];
        match key.as_str() {
            "execution_policy" | "model" | "recovery_from_environment_id" if value.is_null() => {
                continue;
            }
            "execution_policy" => validate_policy(value, true, &loc)?,
            "model" => model_identity(value, &loc)?,
            "recovery_from_environment_id" if valid_environment_id(value) => {}
            "recovery_from_environment_id" => {
                return Err(FastApiError::request_validation(json!([{
                    "type":"string_pattern_mismatch","loc":loc,"msg":"String should match pattern '^[1-9][0-9]*$'","input":value,
                    "ctx":{"pattern":"^[1-9][0-9]*$"}
                }])));
            }
            _ => {
                return Err(FastApiError::request_validation(json!([{
                    "type":"extra_forbidden","loc":loc,"msg":"Extra inputs are not permitted","input":value
                }])));
            }
        }
        if let Some(object) = value.as_object_mut() {
            object.retain(|_, v| !v.is_null())
        }
    }
    fields.retain(|_, v| !v.is_null());
    Ok(())
}

/// A project binding is a policy pair. Never fill half a pair from a reusable Bot.
pub fn inherit_runner_policies(config: &mut Value, bot: &Value) {
    if config["execution_policy"].is_null() && config["model_policy"].is_null() {
        for key in ["execution_policy", "model_policy"] {
            if bot[key].is_object() {
                config[key] = bot[key].clone();
            }
        }
    }
}

/// Only a project-owned group has passed the project agent edit check.
pub fn project_member_model<'a>(group: &Value, member: &'a Value) -> Option<&'a Value> {
    (group["owner_type"] == "project")
        .then(|| member.get("model_override"))
        .flatten()
        .filter(|m| m.is_object())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_project_binding_and_member_selection_leave_source_policies_unchanged() {
        let bot = json!({"execution_policy":{"mode":"fixed","environment_id":"4"},"model_policy":{"mode":"fixed","model":{"model_id":"source"}}});
        let mut inherited = json!({});
        inherit_runner_policies(&mut inherited, &bot);
        assert_eq!(inherited, bot);
        let mut binding = json!({"execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}});
        inherit_runner_policies(&mut binding, &bot);
        assert_eq!(binding["model_policy"]["mode"], "user_select");
        assert_eq!(binding["execution_policy"]["mode"], "user_select");
        let member = json!({"model_override":{"model_id":"role"}});
        assert!(project_member_model(&json!({"owner_type":"workspace"}), &member).is_none());
        assert_eq!(
            project_member_model(&json!({"owner_type":"project"}), &member),
            Some(&member["model_override"])
        );
    }

    #[test]
    fn runner_selection_checks_model_policy_and_recovery_identifiers() {
        for mut bad in [
            json!({"execution_policy":{"mode":"fixed"}}),
            json!({"execution_policy":{"mode":"project_pool","environment_id":"1"}}),
            json!({"execution_policy":{"mode":"fixed","environment_id":"+2"}}),
            json!({"recovery_from_environment_id":"01"}),
            json!({"model":{"runtime":"codex","provider":"test"}}),
            json!({"model":{"runtime":"acp","provider":"test","model_id":"m","source":"cloud","cloud_model":{"name":"m","type":"public","namespace":"default","resource_user_id":0}}}),
            json!({"extra":null}),
        ] {
            assert!(normalize_runner_selection(&mut bad, "runner_selection").is_err());
        }
        let mut valid = json!({"execution_policy":{"mode":"user_select","environment_id":null},
            "model":{"runtime":"acp","provider":"test","model_id":"m","source":null},
            "recovery_from_environment_id":null});
        normalize_runner_selection(&mut valid, "runner_selection").unwrap();
        assert_eq!(
            valid,
            json!({"execution_policy":{"mode":"user_select"},"model":{"runtime":"acp","provider":"test","model_id":"m"}})
        );
    }
}
