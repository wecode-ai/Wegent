/// Extract model identity for diagnostics without exposing execution options or credentials.
fn model_selection_log_fields(runtime_handle: &Value) -> Vec<(&'static str, String)> {
    let selection = runtime_handle
        .get("modelSelection")
        .or_else(|| runtime_handle.get("model_selection"));
    let field = |camel: &str, snake: &str| {
        selection
            .and_then(|value| string_field(value, camel).or_else(|| string_field(value, snake)))
            .unwrap_or_else(|| "none".to_owned())
    };
    vec![
        ("model_selection_present", selection.is_some().to_string()),
        ("model_selection_name", field("modelName", "model_name")),
        ("model_selection_type", field("modelType", "model_type")),
    ]
}

/// Apply model metadata and log changed in-memory assignments when the payload identifies a task.
/// This event does not confirm that the task has been persisted to disk.
fn set_runtime_handle_model_selection(runtime_handle: &mut Value, payload: &Value) {
    let Some(selection) = payload_model_selection(payload) else {
        return;
    };
    let unchanged = runtime_handle
        .get("modelSelection")
        .or_else(|| runtime_handle.get("model_selection"))
        == Some(&selection);
    if !runtime_handle.is_object() {
        *runtime_handle = json!({});
    }
    runtime_handle["modelSelection"] = selection;
    if unchanged {
        return;
    }
    if let Some(task_id) = runtime_task_id(payload) {
        let mut fields = vec![("local_task_id", task_id)];
        fields.extend(model_selection_log_fields(runtime_handle));
        log_executor_event("runtime task model selection updated", &fields);
    }
}

/// Copy explicit model selection or construct it from the existing legacy model fields.
fn payload_model_selection(payload: &Value) -> Option<Value> {
    if let Some(selection) = payload
        .get("modelSelection")
        .or_else(|| payload.get("model_selection"))
        .filter(|value| value.is_object())
    {
        return Some(selection.clone());
    }

    let model_name =
        string_field(payload, "modelId").or_else(|| string_field(payload, "model_id"))?;
    let mut selection = Map::new();
    selection.insert("modelName".to_owned(), Value::String(model_name));
    selection.insert(
        "modelType".to_owned(),
        string_field(payload, "modelType")
            .or_else(|| string_field(payload, "model_type"))
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    selection.insert(
        "options".to_owned(),
        payload
            .get("modelOptions")
            .or_else(|| payload.get("model_options"))
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
    );

    Some(Value::Object(selection))
}

/// Snapshot display metadata from the bound device's exact ACP catalog row.
fn snapshot_acp_model_labels(payload: &mut Value, instance_id: &str, model_id: &str) {
    let Some(mut selection) = payload_model_selection(payload) else {
        return;
    };
    let Some(options) = selection["options"].as_object_mut() else {
        return;
    };
    options.remove("acpModelLabel");
    options.remove("acpProviderLabel");
    if options.get("providerInstanceId").and_then(Value::as_str) == Some(instance_id) {
        match acp_providers::model_index::pinned_labels(instance_id, model_id) {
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
