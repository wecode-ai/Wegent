// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::{string_field, AppIpcError};
use serde_json::{json, Value};

pub(in crate::runtime_work::handler) fn default_runner_model<'a>(
    catalog: &'a Value,
    runtime: &str,
    provider: Option<&str>,
) -> Option<&'a Value> {
    let models = catalog["models"].as_array()?;
    let mut models = models.iter().filter(|model| {
        model["runtime"] == runtime
            && provider.is_none_or(|provider| model["provider_instance_id"] == provider)
    });
    let first = models.next()?;
    if runtime != "acp" {
        return Some(if first["is_default"] == true {
            first
        } else {
            models
                .find(|model| model["is_default"] == true)
                .unwrap_or(first)
        });
    }
    let instance = first["provider_instance_id"].as_str()?;
    let mut selected = first;
    for model in models {
        if model["provider_instance_id"] != instance {
            return None;
        }
        if model["is_default"] == true {
            if selected["is_default"] == true {
                return None;
            }
            selected = model;
        }
    }
    Some(selected)
}

pub(in crate::runtime_work::handler) fn native_model_selection_options(
    model: &Value,
    model_id: &str,
) -> Option<serde_json::Map<String, Value>> {
    let mut options = serde_json::Map::new();
    let provider = model["provider"].as_str();
    if let Some(provider) = provider {
        options.insert("runnerModelProvider".into(), json!(provider));
    }
    if model["runtime"] == "acp" {
        let instance = model["provider_instance_id"]
            .as_str()
            .filter(|id| !id.is_empty())?;
        if provider != Some(instance) {
            return None;
        }
        options.insert("providerInstanceId".into(), json!(instance));
        options.insert("nativeModelId".into(), json!(model_id));
    }
    Some(options)
}

pub(in crate::runtime_work::handler) fn conversation_runner_model(
    model: &Value,
) -> Result<Option<Value>, AppIpcError> {
    if model.is_null() {
        return Ok(None);
    }
    let invalid = || AppIpcError::new("model_unavailable", "Select an available execution model");
    let runtime = model["runtime"].as_str().ok_or_else(invalid)?;
    if !matches!(runtime, "codex" | "claude_code" | "acp") {
        return Err(invalid());
    }
    let provider = string_field(model, "provider").ok_or_else(invalid)?;
    let id = string_field(model, "model_id").ok_or_else(invalid)?;
    let mut selection = json!({"runtime":runtime,"provider":provider,"model_id":id});
    match model["source"].as_str() {
        Some("cloud") if runtime != "acp" => {
            let remote = &model["cloud_model"];
            let name = string_field(remote, "name").ok_or_else(invalid)?;
            let namespace = string_field(remote, "namespace").ok_or_else(invalid)?;
            let owner = remote["resource_user_id"].as_u64().ok_or_else(invalid)?;
            let kind = remote["type"].as_str().ok_or_else(invalid)?;
            if !matches!(kind, "public" | "user" | "group") {
                return Err(invalid());
            }
            selection["source"] = json!("cloud");
            selection["cloud_model"] =
                json!({"name":name,"namespace":namespace,"resource_user_id":owner,"type":kind});
        }
        Some("native") | None if model["cloud_model"].is_null() => {
            selection["source"] = json!("native");
            if runtime == "acp" {
                if string_field(model, "provider_instance_id")
                    .is_some_and(|instance| instance != provider)
                {
                    return Err(invalid());
                }
                selection["provider_instance_id"] = json!(provider);
            }
        }
        _ => return Err(invalid()),
    }
    Ok(Some(selection))
}
