use super::*;
use std::io::Write;

pub(super) async fn prepare_text_model_catalog(
    request: &mut ExecutionRequest,
    generated_files: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if investigation(request) {
        return Ok(());
    }
    if request.extra.get("enable_tools").and_then(Value::as_bool) != Some(false)
        && !super::memory_review::applies(request)
        && !super::supervisor_review::applies(request)
    {
        return Ok(());
    }
    let model = codex_request_model(request);
    // An omitted auxiliary or review model retains native default selection.
    // Restrict the complete effective catalog rather than inventing a replacement.
    let slugs: Vec<_> = model.into_iter().collect();
    let catalog = codex_model_catalog::read_model_overrides(&slugs).await?;
    let effective: Vec<_> = catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|entry| entry["effective"].clone())
        .collect();
    let catalog = restricted_model_catalog(
        &effective,
        super::memory_review::applies(request) || super::supervisor_review::applies_deep(request),
    )?;
    let mut temporary = tempfile::Builder::new()
        .prefix("wework-text-model-")
        .suffix(".json")
        .tempfile()
        .map_err(|error| error.to_string())?;
    temporary
        .write_all(&serde_json::to_vec(&catalog).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    let (file, path) = temporary.keep().map_err(|error| error.to_string())?;
    drop(file);
    request.extra.insert(
        "weworkTextModelCatalog".into(),
        json!(path.to_string_lossy()),
    );
    generated_files.push(path);
    Ok(())
}

#[cfg(test)]
fn text_model_catalog(models: &[Value]) -> Result<Value, String> {
    restricted_model_catalog(models, false)
}

fn restricted_model_catalog(models: &[Value], memory_review: bool) -> Result<Value, String> {
    if models.is_empty()
        || models
            .iter()
            .any(|model| !model.is_object() || !model["slug"].is_string())
    {
        return Err("Invalid text model capability catalog".into());
    }
    let mut models = models.to_vec();
    // Apply-patch exposure is a model capability, not a feature flag. Keep the
    // selected model and provider authentication while removing this capability.
    for model in &mut models {
        model["apply_patch_tool_type"] = Value::Null;
        if memory_review {
            model["tool_mode"] = json!("code_mode_only");
        } else if model.get("tool_mode").is_some() {
            model["tool_mode"] = json!("direct");
        }
    }
    Ok(json!({"models":models}))
}

pub(super) fn configure_text_generation(config: &mut CodexLaunchConfig) {
    configure_no_execution_tools(config);
    isolate_tools(config);
    if let Some(registration) = config.local_proxy_registration.as_deref() {
        local_model_proxy::set_text_only(&registration.0);
    }
}

// Only sandboxed inspection commands are available. No MCP, plugins, apps or escalation.
pub(super) fn configure_investigation(config: &mut CodexLaunchConfig) {
    restrict_tools(config, true);
    isolate_tools(config);
    config.config_overrides.extend([
        "sandbox_mode=\"read-only\"".into(),
        "approval_policy=\"never\"".into(),
        CODEX_DISABLE_AGENTS_OVERRIDE.into(),
    ]);
}

fn isolate_tools(config: &mut CodexLaunchConfig) {
    // A text-only auxiliary turn must not inherit workspace or connector capabilities.
    config.user_developer_instructions.clear();
    config
        .thread_config
        .retain(|key, _| !key.starts_with("mcp_servers"));
    config
        .config_overrides
        .retain(|entry| !entry.starts_with("mcp_servers"));
    config.config_overrides.extend(
        [
            "mcp_servers={}",
            "features.code_mode=false",
            "features.code_mode_only=false",
            "web_search=\"disabled\"",
            "project_doc_max_bytes=0",
            "include_environment_context=false",
            "include_apps_instructions=false",
            "tools.update_plan.enabled=false",
            "tools.experimental_request_user_input.enabled=false",
        ]
        .into_iter()
        .map(str::to_owned),
    );
}

pub(super) fn configure_no_execution_tools(config: &mut CodexLaunchConfig) {
    restrict_tools(config, false);
}

fn restrict_tools(config: &mut CodexLaunchConfig, inspect: bool) {
    for feature in [
        "shell_tool",
        "unified_exec",
        "apply_patch_freeform",
        "apps",
        "plugins",
        "tool_suggest",
        "js_repl",
        "multi_agent",
        "multi_agent_v2",
        "image_generation",
        "request_permissions_tool",
        "default_mode_request_user_input",
        "memories",
        "goals",
        "view_image",
        "stable_environment_tools",
    ] {
        if inspect && matches!(feature, "shell_tool" | "unified_exec") {
            continue;
        }
        config
            .config_overrides
            .push(format!("features.{feature}=false"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_review_catalog_keeps_native_orchestration_without_patch_execution() {
        for mode in [Value::Null, json!("direct"), json!("code_mode_only")] {
            let mut model = json!({"slug":"native", "supports_search_tool":true,
                "apply_patch_tool_type":"freeform", "context_window":100000});
            if !mode.is_null() {
                model["tool_mode"] = mode;
            }
            let catalog = restricted_model_catalog(std::slice::from_ref(&model), true).unwrap();
            model["tool_mode"] = json!("code_mode_only");
            model["apply_patch_tool_type"] = Value::Null;
            assert_eq!(catalog, json!({"models":[model]}));
        }
    }

    #[test]
    fn text_model_catalog_disables_a_model_owned_code_mode_override() {
        let catalog = text_model_catalog(&[json!({"slug":"native", "tool_mode":"code_mode_only", "model_messages":{"instructions_template":"Provider instructions"}})]).unwrap();
        assert_eq!(catalog["models"][0]["tool_mode"], "direct");
        assert_eq!(
            catalog["models"][0]["model_messages"]["instructions_template"],
            "Provider instructions"
        );
    }

    #[test]
    fn text_catalog_removes_patch_capability_without_changing_model_metadata() {
        let model = json!({"slug":"native-model","apply_patch_tool_type":"freeform","context_window":100000,"base_instructions":"Provider instructions","supports_reasoning_summaries":true});
        let catalog = text_model_catalog(std::slice::from_ref(&model)).unwrap();
        let mut expected = model;
        expected["apply_patch_tool_type"] = Value::Null;
        assert_eq!(catalog, json!({"models":[expected]}));
    }

    #[test]
    fn default_model_catalog_preserves_selection_metadata_and_restricts_every_entry() {
        let models = vec![
            json!({"slug":"preferred","priority":0,"is_default":true,"tool_mode":"code_mode_only","apply_patch_tool_type":"freeform"}),
            json!({"slug":"alternate","priority":1,"is_default":false,"apply_patch_tool_type":"function"}),
        ];
        let catalog = text_model_catalog(&models).unwrap();
        for (index, original) in models.iter().enumerate() {
            let result = &catalog["models"][index];
            assert_eq!(result["slug"], original["slug"]);
            assert_eq!(result["priority"], original["priority"]);
            assert_eq!(result["is_default"], original["is_default"]);
            assert!(result["apply_patch_tool_type"].is_null());
        }
        assert_eq!(catalog["models"][0]["tool_mode"], "direct");
        assert!(text_model_catalog(&[]).is_err());
        assert!(text_model_catalog(&[json!({"slug":"valid"}), json!({})]).is_err());
    }

    #[test]
    fn investigation_cannot_use_connectors_or_escalate() {
        let mut config = CodexLaunchConfig::default();
        config
            .thread_config
            .insert("mcp_servers.private".into(), json!({}));
        configure_investigation(&mut config);
        let request:ExecutionRequest=serde_json::from_value(json!({"origin":{"read_only_investigation":true},"enable_tools":false,"runtime_permission_profile":":danger-full-access"})).unwrap();
        assert_eq!(codex_runtime_approval_policy(&request), json!("never"));
        assert_eq!(
            codex_runtime_permission_profile(&request),
            CODEX_READ_ONLY_PERMISSION_PROFILE
        );
        let instructions = effective_instructions::native_instructions(&request, &config);
        assert!(instructions.contains("sandboxed inspection"));
        assert!(!instructions.contains("Do not execute actions"));
        let params = thread_start_params(&request, &config);
        assert_eq!(params["config"]["mcp_servers"], json!({}));
        assert_eq!(params["config"]["features.plugins"], false);
        assert_ne!(params["environments"], json!([]));
    }

    #[test]
    fn text_generation_removes_workspace_and_connector_capabilities() {
        let mut config = CodexLaunchConfig {
            user_developer_instructions: "workspace-specific instructions".to_owned(),
            ..Default::default()
        };
        config.thread_config.insert(
            "mcp_servers.private".to_owned(),
            json!({"command": "private"}),
        );
        config
            .config_overrides
            .push("mcp_servers.private.enabled=true".to_owned());
        configure_text_generation(&mut config);
        assert!(config.user_developer_instructions.is_empty());
        assert!(config.thread_config.is_empty());
        assert!(!config
            .config_overrides
            .iter()
            .any(|entry| entry == "mcp_servers.private.enabled=true"));
        let mut params = Map::new();
        append_thread_launch_params(&mut params, &config);
        assert_eq!(params["config"]["mcp_servers"], json!({}));
        assert_eq!(params["config"]["features.shell_tool"], json!(false));
        assert_eq!(params["config"]["features.goals"], json!(false));
        assert_eq!(params["config"]["features.view_image"], json!(false));
        assert_eq!(params["config"]["web_search"], json!("disabled"));
        let request: ExecutionRequest = serde_json::from_value(json!({
            "enable_tools": false, "ephemeral": true,
            "system_prompt": "Unrelated workspace instructions"
        }))
        .unwrap();
        let params = thread_start_params(&request, &config);
        assert_eq!(params["environments"], json!([]));
        assert_eq!(params["ephemeral"], true);
        assert!(!params["developerInstructions"]
            .as_str()
            .unwrap()
            .contains("Unrelated workspace instructions"));
        let params = turn_start_params("thread", &request, &config, Vec::new());
        assert_eq!(params["environments"], json!([]));

        let mut bot_turn = request;
        bot_turn.bot = json!([{"system_prompt":"Reply with the configured marker."}]);
        let params = thread_start_params(&bot_turn, &config);
        let instructions = params["developerInstructions"].as_str().unwrap();
        assert!(instructions.contains("Reply with the configured marker."));
        assert!(instructions.contains("Do not execute actions or call tools."));
        assert!(!instructions.contains("Unrelated workspace instructions"));
    }
}
