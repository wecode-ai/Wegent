// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::*;

pub(in crate::runtime_work::handler) fn selection_provider_instance<'a>(
    runtime: &str,
    payload: &'a Value,
) -> Result<Option<&'a str>, AppIpcError> {
    if runtime != "acp" {
        return Ok(None);
    }
    let mut instances = [
        payload["providerInstanceId"].as_str(),
        payload["modelOptions"]["providerInstanceId"].as_str(),
        payload["modelSelection"]["options"]["providerInstanceId"].as_str(),
    ]
    .into_iter()
    .flatten();
    let first = instances.next();
    if first.is_some_and(|first| instances.any(|other| other != first)) {
        return Err(creation::creation_error(
            "Conflicting ACP provider instance selections",
        ));
    }
    Ok(first)
}

/// Snapshot display metadata from the bound device's exact ACP catalog row.
pub(in crate::runtime_work::handler) fn snapshot_provider_model_labels(
    payload: &mut Value,
    instance_id: &str,
    model_id: &str,
) {
    let Some(mut selection) = payload_model_selection(payload) else {
        return;
    };
    let Some(options) = selection["options"].as_object_mut() else {
        return;
    };
    options.remove("acpModelLabel");
    options.remove("acpProviderLabel");
    if options.get("providerInstanceId").and_then(Value::as_str) == Some(instance_id) {
        match super::pinned_labels(instance_id, model_id) {
            Ok(Some((model_label, provider_label))) => {
                options.insert("acpModelLabel".to_owned(), Value::String(model_label));
                options.insert("acpProviderLabel".to_owned(), Value::String(provider_label));
            }
            Ok(None) => {}
            Err(error) => {
                log_executor_event("ACP task model labels unavailable", &[("code", error.code)])
            }
        }
    }
    payload["modelSelection"] = selection;
}

#[cfg(test)]
mod model_selection_diagnostics_tests {
    use super::*;

    #[test]
    fn model_selection_logs_only_identity_without_configuration_secrets() {
        let handle = json!({
            "modelSelection": {"modelName":"model-a", "modelType":"public",
                "options":{"api_key":"SYNTHETIC_SECRET","custom":"private option"}},
            "executionRequest":{"auth_token":"SYNTHETIC_SECRET"}
        });
        let fields = model_selection_log_fields(&handle);
        assert_eq!(
            fields,
            vec![
                ("model_selection_present", "true".to_owned()),
                ("model_selection_name", "model-a".to_owned()),
                ("model_selection_type", "public".to_owned()),
            ]
        );
        let encoded = serde_json::to_string(&fields).unwrap();
        assert!(!encoded.contains("SYNTHETIC_SECRET"));
        assert!(!encoded.contains("private option"));
    }
}

pub(in crate::runtime_work::handler) fn pinned_stand_in_model<'a>(
    payload: &'a Value,
    config: &'a Value,
    agent: &'a Value,
) -> Option<&'a Value> {
    // Member profiles resolve their own selections against the same catalog.
    if agent["runtime"] != "acp"
        || payload["memberRuntimeProfiles"]
            .as_array()
            .is_some_and(|profiles| !profiles.is_empty())
    {
        return None;
    }
    if let Some(routing) = payload.get("runnerRouting") {
        return routing.get("model");
    }
    if agent["model_policy"]["mode"] == "fixed" {
        return Some(&agent["model_policy"]["model"]);
    }
    config.get("model").filter(|model| model.is_object())
}

pub(in crate::runtime_work::handler) fn explicit_provider_model(
    model_options: &Value,
) -> Result<Option<Value>, AppIpcError> {
    if let Some(provider) = string_field(model_options, "providerInstanceId") {
        if string_field(model_options, "runnerModelProvider")
            .is_some_and(|candidate| candidate != provider)
        {
            return Err(AppIpcError::new(
                "model_unavailable",
                "ACP model and execution tool do not match",
            ));
        }
        let model_id = string_field(model_options, "nativeModelId").ok_or_else(|| {
            AppIpcError::new("model_unavailable", "Select an ACP model for this tool")
        })?;
        return Ok(Some(
            json!({"runtime":"acp","provider":provider,"model_id":model_id,"source":"native"}),
        ));
    }
    Ok(None)
}

pub(in crate::runtime_work::handler) fn bind_coordinator_provider(
    intent: &mut Value,
    runtime: &str,
    model: &Value,
    options: &Value,
) -> Result<(), AppIpcError> {
    if runtime == "acp" {
        intent["providerInstanceId"] = model["provider"]
            .as_str()
            .map(|id| json!(id))
            .or_else(|| options.pointer("/modelOptions/providerInstanceId").cloned())
            .ok_or_else(|| {
                AppIpcError::new("provider_unavailable", "Choose an ACP provider instance")
            })?;
        intent["modelId"] = model["model_id"].clone();
        intent["modelType"] = json!("runtime");
    }
    Ok(())
}
